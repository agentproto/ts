import { describe, expect, it } from "vitest"

import type { SessionDescriptor, SessionOutcome } from "../client/types.js"
import {
  ACTIVITY_ROW_MAX,
  activityLineFor,
  SEPARATOR_ID,
  STALL_AFTER_MS,
  bucketFor,
  buildSessionRows,
  buildSessionTree,
  collapseResumeChains,
  compareSessions,
  contextValueFor,
  contextPercent,
  descriptionFor,
  formatDuration,
  activityFor,
  iconFor,
  iconForSession,
  isOutcomeCompleted,
  presenceIconFor,
  subtreeBusiestActivity,
  isResumableInPlace,
  isStalled,
  isolationLabelFor,
  labelFor,
  relativeTime,
  worktreeName,
  silentForMs,
  tooltipFieldsFor,
  treeContextValueFor,
  TREE_REPAINT_INTERVAL_MS,
  withArchivedTag,
  type SeparatorNode,
  type SessionNode,
  type TreeNode,
} from "./sessionsTree.logic.js"

/** Blocked on the human with something to answer: only a flagged turn that
 *  carries a question reads as needs-you; a bare `awaitingInput` is a calm,
 *  parked session (the shared classifier's `idle-awaiting`). */
const ASKING = {
  awaitingInput: true,
  awaitingQuestion: { text: "proceed?", source: "heuristic" as const },
} satisfies Partial<SessionDescriptor>

function session(over: Partial<SessionDescriptor> = {}): SessionDescriptor {
  return {
    id: "s1",
    kind: "agent-cli",
    workspaceSlug: "ws",
    command: "claude-code --print",
    pid: 123,
    status: "running",
    startedAt: "2026-01-01T00:00:00Z",
    ...over,
  }
}

/** A full (non-compact) recorded outcome — the shape `session_mark_completed`
 *  / the "Mark as completed" relabel write. Defaults to a bare error death so
 *  a test only states the resolution it cares about. */
function fullOutcome(over: Partial<SessionOutcome> = {}): SessionOutcome {
  return {
    source: "derived",
    status: "empty",
    termination: { status: "error" },
    recordedAt: "2026-01-01T00:00:00Z",
    ...over,
  }
}

describe("labelFor", () => {
  it("prefers label over command", () => {
    expect(labelFor(session({ label: "sales-analysis" }))).toBe("sales-analysis")
  })
  it("falls back to title when label is unset", () => {
    expect(labelFor(session({ label: undefined, title: "Fix the login bug" }))).toBe(
      "Fix the login bug",
    )
  })
  it("prefers label over title", () => {
    expect(
      labelFor(session({ label: "sales-analysis", title: "Fix the login bug" })),
    ).toBe("sales-analysis")
  })
  it("falls back to the friendly adapter · id name when both label and title are unset", () => {
    // FIX D: the fallback names the session by adapter (or kind) + a short id,
    // NOT the raw argv `command` — which read as noise in a tree row.
    expect(labelFor(session({ label: undefined, title: undefined }))).toBe("agent-cli · s1")
    expect(
      labelFor(session({ label: undefined, title: undefined, adapterSlug: "claude-code" })),
    ).toBe("claude-code · s1")
  })
})

describe("descriptionFor", () => {
  it("joins adapterSlug, model, status", () => {
    expect(descriptionFor(session({ adapterSlug: "claude-code", model: "sonnet" }))).toBe(
      "claude-code · sonnet · running",
    )
  })
  it("falls back to kind when adapterSlug is unset, omits model when unset", () => {
    expect(descriptionFor(session({ adapterSlug: undefined, model: undefined, kind: "terminal" }))).toBe(
      "terminal · running",
    )
  })

  describe("with a DescriptionContext", () => {
    const now = Date.parse("2026-01-06T00:00:00Z")

    it("leads with the awaitingQuestion text when one is pending — the why-it-waits answer", () => {
      const s = session({
        startedAt: "2026-01-01T00:00:00Z",
        awaitingInput: true,
        awaitingQuestion: {
          text: "Context is at 69%. Continue fresh to avoid losing continuity?",
          options: ["continue-fresh", "keep-going"],
          source: "structured",
        },
        activitySummary: { text: "build daemon", state: "idle", at: "2026-01-01T12:00:00Z" },
      })
      expect(descriptionFor(s, { now })).toBe(
        "Context is at 69%. Continue fresh to avoid losing continuity? · build daemon · in-place · 5 days ago",
      )
    })
    it("truncates an over-long question to ACTIVITY_ROW_MAX", () => {
      const long = "x".repeat(120) + "?"
      const s = session({
        awaitingInput: true,
        awaitingQuestion: { text: long, source: "heuristic" },
      })
      expect(descriptionFor(s, {})).toBe(`${"x".repeat(71)}… · in-place`)
    })
    it("shows the calm parked phrase (not the question glyph's implication) when awaitingInput has no question", () => {
      const s = session({ awaitingInput: true })
      expect(descriptionFor(s, {})).toBe("idle, waiting for next prompt · in-place")
      // A permission-parked session is NOT the parked phrase — it stays on
      // the permissions vocabulary.
      expect(descriptionFor(session({ awaitingPermission: true }), {})).toBe("in-place")
    })

    it("renders isolation · relative time, worktree first", () => {
      const s = session({
        startedAt: "2026-01-01T00:00:00Z",
        worktreePath: "/repo/.worktrees/fix-login",
        tokensIn: 120,
        tokensOut: 45,
      })
      // Token counts are deliberately absent: a raw +in -out per row is a
      // number nobody acts on. See descriptionFor's docblock.
      expect(descriptionFor(s, { now })).toBe("⑂ fix-login · 5 days ago")
    })
    it("leads with `in-place` when the session isn't in a worktree", () => {
      const s = session({ startedAt: "2026-01-01T00:00:00Z", tokensIn: 10, tokensOut: 5 })
      expect(descriptionFor(s, { now })).toBe("in-place · 5 days ago")
    })
    it("omits relative time when ctx.now is unset", () => {
      const s = session({ startedAt: "2026-01-01T00:00:00Z", worktreePath: "/repo/.worktrees/wt-a" })
      expect(descriptionFor(s, {})).toBe("⑂ wt-a")
    })
    it("still renders the isolation lead when ctx has no other resolvable parts", () => {
      // Isolation is always present — there is no "empty" description with ctx.
      expect(descriptionFor(session(), {})).toBe("in-place")
    })

    it("appends the origin source after the isolation lead", () => {
      expect(descriptionFor(session({ origin: "codex" }), {})).toBe("in-place · via codex")
      expect(descriptionFor(session({ origin: "cron" }), { now: undefined })).toContain("via cron")
    })

    it("LEADS the row with the live activity line when present", () => {
      const s = session({
        startedAt: "2026-01-01T00:00:00Z",
        worktreePath: "/repo/.worktrees/fix-login",
        activitySummary: { text: "Patched the token refresh path.", state: "au travail", at: "x" },
      })
      // Activity outranks the isolation/time metadata, which follows it.
      expect(descriptionFor(s, { now })).toBe(
        "Patched the token refresh path. · ⑂ fix-login · 5 days ago",
      )
    })

    it("reads exactly as before when there is no activity line", () => {
      // Absent activitySummary (no turn-end yet, or a renamed session) → the
      // row is byte-identical to the pre-feature rendering.
      const s = session({ startedAt: "2026-01-01T00:00:00Z" })
      expect(descriptionFor(s, { now })).toBe("in-place · 5 days ago")
    })

    it("appends a bg-tasks-pending suffix when the session parked with work outstanding", () => {
      const s = session({ startedAt: "2026-01-01T00:00:00Z", pendingBgTasks: 2 })
      expect(descriptionFor(s, { now })).toBe("in-place · 5 days ago · 2 bg tasks pending")
      // Singular grammar, and absent/zero pendingBgTasks add nothing.
      expect(
        descriptionFor(session({ startedAt: "2026-01-01T00:00:00Z", pendingBgTasks: 1 }), { now }),
      ).toContain("1 bg task pending")
      expect(descriptionFor(session({ startedAt: "2026-01-01T00:00:00Z" }), { now })).not.toContain(
        "bg task",
      )
    })

    it("appends the N queued badge when prompts sit in the session's FIFO", () => {
      const s = session({ startedAt: "2026-01-01T00:00:00Z", queuedPrompts: 2 })
      expect(descriptionFor(s, { now })).toBe("in-place · 5 days ago · ⧉ 2 queued")
      // Singular grammar, and absent/zero queuedPrompts add nothing.
      expect(
        descriptionFor(session({ startedAt: "2026-01-01T00:00:00Z", queuedPrompts: 1 }), { now }),
      ).toContain("⧉ 1 queued")
      expect(descriptionFor(session({ startedAt: "2026-01-01T00:00:00Z" }), { now })).not.toContain(
        "queued",
      )
    })
  })
})

describe("activityLineFor", () => {
  it("returns undefined when there is no activity summary", () => {
    expect(activityLineFor(session())).toBeUndefined()
  })
  it("treats blank/whitespace text as absent", () => {
    expect(activityLineFor(session({ activitySummary: { text: "   ", state: "au travail", at: "x" } }))).toBeUndefined()
  })
  it("returns short text verbatim", () => {
    expect(
      activityLineFor(session({ activitySummary: { text: "Running the tests", state: "au travail", at: "x" } })),
    ).toBe("Running the tests")
  })
  it("truncates a long line to the row cap with an ellipsis", () => {
    const long = "y".repeat(200)
    const out = activityLineFor(session({ activitySummary: { text: long, state: "au travail", at: "x" } }))!
    expect(out.length).toBe(ACTIVITY_ROW_MAX)
    expect(out.endsWith("…")).toBe(true)
  })
})

describe("tooltipFieldsFor — activity", () => {
  it("carries the full (untruncated) activity line + state", () => {
    const long = "z".repeat(200)
    const fields = tooltipFieldsFor(
      session({ activitySummary: { text: long, state: "au travail", at: "x" } }),
    )
    const activity = fields.find(f => f.label === "activity")
    expect(activity?.value).toBe(`${long} (au travail)`)
  })
  it("omits the activity field when there is no summary", () => {
    const fields = tooltipFieldsFor(session())
    expect(fields.find(f => f.label === "activity")).toBeUndefined()
  })
  it("carries the awaitingQuestion as the leading 'waiting on' field", () => {
    const s = session({
      awaitingInput: true,
      awaitingQuestion: {
        text: "Context is at 69%. Continue fresh to avoid losing continuity?",
        options: ["continue-fresh", "handoff:gemini", "keep-going"],
        source: "structured",
        recommended: "continue-fresh",
      },
    })
    const fields = tooltipFieldsFor(s)
    expect(fields[0]).toEqual({ label: "id", value: "s1" })
    const waiting = fields.find(f => f.label === "waiting on")
    expect(waiting?.value).toContain("Context is at 69%. Continue fresh to avoid losing continuity?")
    expect(waiting?.value).toContain("$(check) continue-fresh")
    expect(waiting?.value).toContain("· handoff:gemini")
  })
  it("carries the calm parked phrase when awaitingInput has no question", () => {
    const fields = tooltipFieldsFor(session({ awaitingInput: true }))
    expect(fields.find(f => f.label === "waiting on")?.value).toBe("idle, waiting for next prompt")
  })
})

describe("worktreeName / isolationLabelFor", () => {
  it("returns the leaf directory name of the worktree path", () => {
    expect(worktreeName(session({ worktreePath: "/repo/.worktrees/fix-login" }))).toBe("fix-login")
  })
  it("handles a trailing slash and backslash separators", () => {
    expect(worktreeName(session({ worktreePath: "/repo/.worktrees/wt-a/" }))).toBe("wt-a")
    expect(worktreeName(session({ worktreePath: "C:\\repo\\.worktrees\\wt-b" }))).toBe("wt-b")
  })
  it("is undefined when there is no worktree path", () => {
    expect(worktreeName(session({ worktreePath: undefined }))).toBeUndefined()
  })
  it("labels a worktree session with the fork glyph and its leaf name", () => {
    expect(isolationLabelFor(session({ worktreePath: "/repo/.worktrees/fix-login" }))).toBe(
      "⑂ fix-login",
    )
  })
  it("labels a non-worktree session `in-place`", () => {
    expect(isolationLabelFor(session({ worktreePath: undefined }))).toBe("in-place")
  })
})

describe("relativeTime", () => {
  const now = Date.parse("2026-01-10T12:00:00Z")

  it("just now for sub-45s deltas", () => {
    expect(relativeTime("2026-01-10T11:59:30Z", now)).toBe("just now")
  })
  it("minutes ago", () => {
    expect(relativeTime("2026-01-10T11:58:00Z", now)).toBe("2 mins ago")
    expect(relativeTime("2026-01-10T11:59:00Z", now)).toBe("1 min ago")
  })
  it("hours ago", () => {
    expect(relativeTime("2026-01-10T10:00:00Z", now)).toBe("2 hrs ago")
    expect(relativeTime("2026-01-10T11:00:00Z", now)).toBe("1 hr ago")
  })
  it("days ago", () => {
    expect(relativeTime("2026-01-05T12:00:00Z", now)).toBe("5 days ago")
    expect(relativeTime("2026-01-09T12:00:00Z", now)).toBe("1 day ago")
  })
  it("months ago", () => {
    expect(relativeTime("2025-11-01T12:00:00Z", now)).toBe("2 months ago")
  })
  it("years ago", () => {
    expect(relativeTime("2024-01-10T12:00:00Z", now)).toBe("2 years ago")
  })
  it("clamps a future timestamp (clock skew) to just now instead of a negative duration", () => {
    expect(relativeTime("2026-01-10T13:00:00Z", now)).toBe("just now")
  })
  it("renders an em dash for an unparsable timestamp", () => {
    expect(relativeTime("not-a-date", now)).toBe("—")
  })
})

describe("subagents nest under their spawner", () => {
  const now = Date.parse("2026-07-16T12:00:00Z")
  const at = (iso: string) => iso

  it("puts children under the session that spawned them, at any depth", () => {
    const rows = buildSessionRows(
      [
        session({ id: "leaf", parentSessionId: "worker", startedAt: at("2026-07-16T11:00:00Z") }),
        session({ id: "root", startedAt: at("2026-07-16T11:00:00Z") }),
        session({ id: "worker", parentSessionId: "root", startedAt: at("2026-07-16T11:00:00Z") }),
      ],
      now,
    )
    // One top-level row: the spawner. The chain hangs off it.
    expect(rows).toHaveLength(1)
    const root = rows[0] as SessionNode
    expect(root.session.id).toBe("root")
    expect(root.children.map(c => c.session.id)).toEqual(["worker"])
    expect(root.children[0]!.children.map(c => c.session.id)).toEqual(["leaf"])
  })

  it("says how many subagents a spawner has, so a collapsed row still tells you", () => {
    const rows = buildSessionRows(
      [
        session({ id: "root", startedAt: at("2026-07-16T11:00:00Z") }),
        session({ id: "a", parentSessionId: "root", startedAt: at("2026-07-16T11:00:00Z") }),
        session({ id: "b", parentSessionId: "root", startedAt: at("2026-07-16T11:00:00Z") }),
      ],
      now,
    )
    const root = rows[0] as SessionNode
    expect(descriptionFor(root.session, { now, childCount: root.children.length })).toBe(
      "in-place · 1 hr ago · 2 subagents",
    )
    // A leaf claims no subagents (isolation still leads).
    expect(descriptionFor(root.children[0]!.session, { now, childCount: 0 })).toBe(
      "in-place · 1 hr ago",
    )
  })

  it("keeps a subtree with its spawner across the 24h divider", () => {
    // A child started today under a parent started last week must not float
    // up to the recent side on its own — the subtree belongs to its root.
    const rows = buildSessionRows(
      [
        session({ id: "old-root", startedAt: at("2026-07-09T11:00:00Z") }),
        session({ id: "fresh-child", parentSessionId: "old-root", startedAt: at("2026-07-16T11:00:00Z") }),
        session({ id: "recent", startedAt: at("2026-07-16T11:00:00Z") }),
      ],
      now,
    )
    const ids = rows.map(r => ("kind" in r ? r.id : r.session.id))
    expect(ids).toEqual(["recent", SEPARATOR_ID, "old-root"])
    const oldRoot = rows[2] as SessionNode
    expect(oldRoot.children.map(c => c.session.id)).toEqual(["fresh-child"])
  })

  it("never orphans a child whose spawner is gone — it becomes a root, not a dropped row", () => {
    const rows = buildSessionRows(
      [session({ id: "orphan", parentSessionId: "reaped", startedAt: at("2026-07-16T11:00:00Z") })],
      now,
    )
    expect(rows).toHaveLength(1)
    expect((rows[0] as SessionNode).session.id).toBe("orphan")
  })
})

const NOW_WAIT = Date.parse("2026-01-02T00:00:00Z")

describe("tooltipFieldsFor — passive waits", () => {
  it("lists what the session waits on, and who watches a parked one", () => {
    const waits = tooltipFieldsFor(
      session({ waitingOn: [{ kind: "watch", label: "PR #9" }, { kind: "inbox" }] }),
    )
    expect(waits).toContainEqual({ label: "waiting on", value: "PR #9; inbox" })
    const watched = tooltipFieldsFor(
      session({ watchers: 1, watcherDetails: [{ watcherLabel: "supervisor", event: "turn-end", since: "2026-01-01T00:00:00Z" }] }),
    )
    expect(watched).toContainEqual({ label: "watched by", value: "supervisor" })
  })
})

describe("fine status projections", () => {
  it("projects waiting rows onto the waiting activity, with the dashed icon", () => {
    expect(activityFor(session({ childrenBusy: 1 }), NOW_WAIT)).toBe("waiting")
    expect(activityFor(session({ watchers: 1 }), NOW_WAIT)).toBe("waiting")
    expect(iconForSession(session({ watchers: 1 }), NOW_WAIT)).toEqual({ id: "circle-dashed" })
  })

  it("rolls a collapsed subtree up by the shared rank: working below beats waiting above", () => {
    const parent: SessionNode = {
      session: session({ id: "p", childrenBusy: 1 }),
      children: [{ session: session({ id: "c", busy: true, lastActivityAt: new Date(NOW_WAIT - 1000).toISOString() }), children: [] }],
    }
    expect(subtreeBusiestActivity(parent, NOW_WAIT)).toBe("working")
  })

  it("keeps a last-turn failure on the stalled activity (the webview row labels it apart)", () => {
    expect(activityFor(session({ lastTurnErroredAt: "2026-01-01T00:05:00Z" }), NOW_WAIT)).toBe("stalled")
  })
})

describe("activityFor", () => {
  it("names what a session is doing, not whether its process is up", () => {
    expect(activityFor(session())).toBe("idle")
    expect(activityFor(session({ busy: true }))).toBe("working")
    expect(activityFor(session(ASKING))).toBe("needs-you")
    // A bare awaitingInput has nothing to answer: it reads as parked, not blocked.
    expect(activityFor(session({ awaitingInput: true }))).toBe("idle")
    expect(activityFor(session({ awaitingPermission: true }))).toBe("needs-you")
    expect(activityFor(session({ status: "exited", exitCode: 0 }))).toBe("done")
    expect(activityFor(session({ status: "error" }))).toBe("failed")
    expect(activityFor(session({ status: "exited", exitCode: 7 }))).toBe("failed")
  })

  it("being STOPPED is not failing — SIGTERM's exit code must not read as a crash", () => {
    // Stop sends SIGTERM, so a stopped session carries exitCode 143 and the
    // old isErrored() check painted it red. Two sessions on a real daemon
    // were marked as failures purely because the user pressed Stop.
    // Regression guard for the sessionsTree.logic.ts:194 fix — must never
    // regress into "failed" no matter what killedMidTurn/turnsCompleted say.
    expect(activityFor(session({ status: "killed", exitCode: 143 }))).toBe("stopped")
    expect(activityFor(session({ status: "killed", exitCode: 137 }))).toBe("stopped")
    expect(activityFor(session({ status: "killed" }))).toBe("stopped")
    expect(
      activityFor(session({ status: "killed", exitCode: 143, killedMidTurn: true, turnsCompleted: 3 })),
    ).toBe("stopped")
  })

  it("a child reaped by its supervisor AFTER finishing reads as complete, not stopped", () => {
    // The reported bug, verbatim: a supervisor's ordinary post-success
    // cleanup — kill() called while idle, after the child's only turn had
    // already completed. `killedMidTurn: false` is what the daemon captured
    // at the instant kill() ran, honestly, before busy could go stale.
    expect(
      activityFor(session({ status: "killed", killedMidTurn: false, turnsCompleted: 1 })),
    ).toBe("done")
    // Same read whether killedMidTurn is explicitly false or simply absent
    // (a fresh kill() always sets it, but nothing else does).
    expect(activityFor(session({ status: "killed", turnsCompleted: 2 }))).toBe("done")
  })

  it("a session killed by the user MID-TURN still reads as stopped, even with prior completed turns", () => {
    // turnsCompleted alone is too weak: a session killed mid-SECOND-turn
    // also has turnsCompleted: 1, identical to the reaped-after-finish case
    // above. killedMidTurn: true — captured at the instant kill() ran — is
    // what tells them apart.
    expect(
      activityFor(session({ status: "killed", killedMidTurn: true, turnsCompleted: 1 })),
    ).toBe("stopped")
  })

  it("a session killed before ever finishing a turn reads as stopped, not done", () => {
    // Nothing to call "complete" — killedMidTurn is false/absent, but
    // turnsCompleted is 0/absent too, so there is no finished work to credit.
    expect(activityFor(session({ status: "killed", turnsCompleted: 0 }))).toBe("stopped")
  })

  it("a session that exited non-zero still reads as failed", () => {
    expect(activityFor(session({ status: "exited", exitCode: 7 }))).toBe("failed")
  })

  it("ranks what needs a human above everything else", () => {
    expect(activityFor(session({ busy: true, ...ASKING }))).toBe("needs-you")
  })

  it("an alive, idle session with background tasks pending reads as parked-bg", () => {
    // The session ended its turn with work outstanding — a silent dead end
    // unless someone re-prompts. It must NOT read as plain idle.
    expect(activityFor(session({ pendingBgTasks: 2 }))).toBe("parked-bg")
    expect(activityFor(session({ pendingBgTasks: 1 }))).toBe("parked-bg")
  })

  it("a busy session with pendingBgTasks is working, never parked-bg", () => {
    // The bg check sits AFTER busy: a turn in flight outranks leftover
    // background work from the previous one.
    expect(activityFor(session({ busy: true, pendingBgTasks: 3 }))).toBe("working")
    // A starting session hasn't finished a turn yet either.
    expect(activityFor(session({ status: "starting", pendingBgTasks: 1 }))).toBe("working")
    // needs-you outranks parked-bg too.
    expect(activityFor(session({ ...ASKING, pendingBgTasks: 1 }))).toBe("needs-you")
  })

  it("parked-bg tolerates the field's absence (older daemon) and zero", () => {
    expect(activityFor(session())).toBe("idle")
    expect(activityFor(session({ pendingBgTasks: 0 }))).toBe("idle")
  })

  it("parked-bg never applies to a terminal session", () => {
    expect(activityFor(session({ status: "exited", exitCode: 0, pendingBgTasks: 2 }))).toBe("done")
    expect(activityFor(session({ status: "killed", pendingBgTasks: 2 }))).toBe("stopped")
  })

  it("an idle session whose last turn errored in-band reads as stalled, not idle", () => {
    // The adapter's OWN turn-end reported failure while the process stayed
    // alive — status never left "running" — so nothing else would flag it.
    expect(activityFor(session({ lastTurnErroredAt: "2026-01-01T00:05:00Z" }))).toBe("stalled")
  })

  it("a busy session retrying after a prior turn error reads as working, not stalled", () => {
    // The marker survives until the retry's own turn-end clears it — while
    // that retry is in flight, busy outranks the stale marker.
    expect(activityFor(session({ busy: true, lastTurnErroredAt: "2026-01-01T00:05:00Z" }))).toBe(
      "working",
    )
  })

  it("needs-you and mid-turn stall both outrank a stale turn-error marker", () => {
    expect(
      activityFor(session({ ...ASKING, lastTurnErroredAt: "2026-01-01T00:05:00Z" })),
    ).toBe("needs-you")
  })

  it("a turn-error marker outranks parked-bg", () => {
    expect(
      activityFor(session({ pendingBgTasks: 2, lastTurnErroredAt: "2026-01-01T00:05:00Z" })),
    ).toBe("stalled")
  })

  it("a turn-error marker never applies to a terminal session", () => {
    expect(
      activityFor(session({ status: "exited", exitCode: 0, lastTurnErroredAt: "2026-01-01T00:05:00Z" })),
    ).toBe("done")
  })

  it("a terminal session an operator RESOLVED as completed reads done, however it died", () => {
    // The FAILED-badge case: a sandbox box that died AFTER its work was
    // pushed. `session_mark_completed` records the resolution on `outcome`
    // without touching status / exitCode / endedReason.
    expect(
      activityFor(
        session({ status: "error", outcome: fullOutcome({ verdict: "done" }) }),
      ),
    ).toBe("done")
    // The compact list projection keeps only the verdict — same answer.
    expect(activityFor(session({ status: "exited", exitCode: 1, outcome: { status: "empty", verdict: "done" } }))).toBe("done")
    // The "Mark as completed" relabel (verdict-free) counts too.
    expect(
      activityFor(
        session({
          status: "error",
          outcome: fullOutcome({ termination: { status: "error", reason: "operator-completed", previousReason: "crashed" } }),
        }),
      ),
    ).toBe("done")
  })

  it("any other recorded verdict keeps the failed reading", () => {
    expect(
      activityFor(session({ status: "error", outcome: fullOutcome({ verdict: "partial" }) })),
    ).toBe("failed")
  })
})

describe("isOutcomeCompleted", () => {
  it("is true for a done verdict or the operator-completed relabel, false otherwise", () => {
    expect(isOutcomeCompleted(session({}))).toBe(false)
    expect(isOutcomeCompleted(session({ outcome: { status: "empty" } }))).toBe(false)
    expect(isOutcomeCompleted(session({ outcome: { status: "empty", verdict: "done" } }))).toBe(true)
    expect(
      isOutcomeCompleted(
        session({ outcome: fullOutcome({ termination: { status: "killed", reason: "operator-completed" } }) }),
      ),
    ).toBe(true)
    expect(isOutcomeCompleted(session({ outcome: { status: "empty", verdict: "failed" } }))).toBe(false)
  })
})

describe("iconFor", () => {
  it("a dot at rest, spinning outline in motion", () => {
    // `play` (▷) is an ACTION glyph — it read "press me to run" on the most
    // common row on screen. A dot is a state.
    expect(iconFor(session()).id).toMatch(/^circle-(filled|outline)$/)
    // One agent thinking, not two things being reconciled (`sync~spin`).
    expect(iconFor(session({ busy: true }))).toEqual({ id: "loading~spin" })
  })

  it("fills the idle dot only while the session's output is unread", () => {
    // Weight is the read-receipt: filled = "something here you haven't seen".
    // Every idle session used to be filled, which made the loudest mark on
    // screen the one carrying no information.
    const idle = session()
    expect(iconFor(idle, undefined, true)).toEqual({ id: "circle-filled" })
    expect(iconFor(idle, undefined, false)).toEqual({ id: "circle-outline" })
  })

  it("fills the dot when there is no receipt at all", () => {
    // Unknown must not read as read: hiding new output is the worse failure.
    expect(iconFor(session(), undefined, undefined)).toEqual({ id: "circle-filled" })
  })

  it("keeps unread off every state that already asks a louder question", () => {
    // A spinner claiming novelty, or a ✗ going hollow because you read it,
    // would both be lies about a different axis.
    expect(iconFor(session({ busy: true }), undefined, true)).toEqual({ id: "loading~spin" })
    expect(iconFor(session({ status: "error" }), undefined, true)).toEqual({ id: "error", color: "error" })
    expect(iconFor(session({ status: "exited", exitCode: 0 }), undefined, false)).toEqual({ id: "check" })
    expect(iconFor(session(ASKING), undefined, false)).toEqual({
      id: "question",
      color: "warning",
    })
  })

  it("spins a starting session instead of parking it", () => {
    // Coming up is motion. `starting` isn't `busy`, so it fell through to the
    // idle dot and a booting adapter looked identical to an agent parked for
    // an hour — including the one the spawn wizard has just put on screen.
    expect(iconFor(session({ status: "starting" }))).toEqual({ id: "loading~spin" })
  })

  it("a finished session gets a check, not a prohibition sign", () => {
    // circle-slash (⊘) read "forbidden" on a session that did exactly its job.
    expect(iconFor(session({ status: "exited", exitCode: 0 }))).toEqual({ id: "check" })
  })

  it("⊘ now means what it looks like: you stopped this", () => {
    expect(iconFor(session({ status: "killed", exitCode: 143 }))).toEqual({ id: "circle-slash" })
  })

  it("keeps failure and attention loud", () => {
    expect(iconFor(session({ status: "error" }))).toEqual({ id: "error", color: "error" })
    expect(iconFor(session({ status: "exited", exitCode: 1 }))).toEqual({ id: "error", color: "error" })
    expect(iconFor(session(ASKING))).toEqual({ id: "question", color: "warning" })
    expect(iconFor(session({ awaitingPermission: true }))).toEqual({ id: "question", color: "warning" })
    expect(iconFor(session({ busy: true, ...ASKING }))).toEqual({
      id: "question",
      color: "warning",
    })
  })
})

describe("presenceIconFor — the four dashboard presence states", () => {
  it("full filled circle for running, dashed (half) for tending", () => {
    expect(presenceIconFor("running")).toEqual({ id: "circle-filled" })
    // No literal half-circle exists in the codicon set — `circle-dashed` is
    // the closest available, reading "present but not fully turned".
    expect(presenceIconFor("tending")).toEqual({ id: "circle-dashed" })
  })

  it("amber question for attention, hollow for quiet", () => {
    expect(presenceIconFor("attention")).toEqual({ id: "question", color: "warning" })
    expect(presenceIconFor("quiet")).toEqual({ id: "circle-outline" })
  })
})

describe("iconForSession — the shared classifier drives the tree row icon", () => {
  // NOW is 60s after the fixture's startedAt; a lastActivityAt younger than
  // that sits inside the shared grace window.
  const NOW = Date.parse("2026-01-01T00:01:20Z") // 80s after the bare fixture ("T00:00:00Z")
  const freshAt = "2026-01-01T00:01:00Z" // 60s before NOW — just finished, in grace

  it("shows the full dot for a just-finished session still inside the grace window", () => {
    expect(iconForSession(session({ busy: false, lastActivityAt: freshAt }), NOW)).toEqual({
      id: "circle-filled",
    })
  })

  it("shows the resting hollow dot once the grace window has elapsed", () => {
    const idleSince = "2026-01-01T00:00:00Z" // 80s before NOW — past the 60s grace
    expect(iconForSession(session({ busy: false, lastActivityAt: idleSince }), NOW, false)).toEqual({
      id: "circle-outline",
    })
  })

  it("shows the half (dashed) icon for a supervisor tending its busy children", () => {
    expect(iconForSession(session({ busy: false, childrenBusy: 2 }), NOW)).toEqual({
      id: "circle-dashed",
    })
  })

  it("shows the half (dashed) icon for a session waiting on live background tasks", () => {
    expect(
      iconForSession(
        // The client descriptor type predates `backgroundTasks`; the runtime
        // classifier reads it structurally, so widen the literal.
        session({
          busy: false,
          backgroundTasks: [{ taskId: "t1", status: "running", startedAt: "2026-01-01T00:00:00Z" }],
        } as Partial<SessionDescriptor>),
        NOW,
      ),
    ).toEqual({ id: "circle-dashed" })
  })

  it("shows the amber clock for pendingBgTasks alone: quiet, but with its own tell (no wake-up path, so not tending)", () => {
    expect(iconForSession(session({ busy: false, pendingBgTasks: 1 }), NOW)).toEqual({
      id: "clock",
      color: "warning",
    })
  })

  it("keeps the needed-amber only for a session blocked on a real question", () => {
    expect(
      iconForSession(session({ awaitingInput: true, awaitingQuestion: { text: "q?", source: "heuristic" } }), NOW),
    ).toEqual({ id: "question", color: "warning" })
  })

  it("calms an awaitingInput session with NO question into the parked read — no alarming glyph", () => {
    // Nothing to answer: the row is parked until the next prompt ("idle,
    // waiting for next prompt"), so it wears the idle dot like any other
    // resting session instead of the amber "?" — the unread fill logic
    // carries over unchanged.
    expect(iconForSession(session({ awaitingInput: true }), NOW, false)).toEqual({
      id: "circle-outline",
    })
    // Unread unknown → the filled read-receipt dot, same as a plain idle row.
    expect(iconForSession(session({ awaitingInput: true }), NOW)).toEqual({
      id: "circle-filled",
    })
  })

  it("preserves the terminal + stalled rich icons instead of folding them onto presence", () => {
    expect(iconForSession(session({ status: "error" }), NOW)).toEqual({ id: "error", color: "error" })
    // Busy but silent past STALL_AFTER_MS → stalled keeps its warning icon rather
    // than reading as a healthy "running" fill.
    const stalled = session({ busy: true, lastActivityAt: "2025-12-31T00:00:00Z" })
    expect(iconForSession(stalled, NOW)).toEqual({ id: "warning", color: "warning" })
  })

  it("honours a configured (non-default) grace window", () => {
    // busy:false with lastActivityAt 60s back → past the default 60s, so it
    // settles; but a configured 600s window keeps it running.
    const at = "2026-01-01T00:00:20Z" // 60s before the NOW above
    expect(iconForSession(session({ busy: false, lastActivityAt: at }), NOW, false)).toEqual({
      id: "circle-outline",
    })
    expect(iconForSession(session({ busy: false, lastActivityAt: at }), NOW, false, 600)).toEqual({
      id: "circle-filled",
    })
  })
})

describe("contextValueFor", () => {
  it("session-live for running, non-awaiting", () => {
    expect(contextValueFor(session())).toBe("session-live")
  })
  it("session-pending for an optimistic row, so no menu offers to act on it", () => {
    // Prompt/stop/restart against an id the daemon has never heard of can only
    // 404. The row exists to say "this is coming up", nothing more.
    expect(contextValueFor(session({ id: "pending:1", status: "starting" }))).toBe("session-pending")
  })
  it("session-awaiting when awaitingInput", () => {
    expect(contextValueFor(session({ awaitingInput: true }))).toBe("session-awaiting")
  })
  it("session-awaiting when awaitingPermission", () => {
    expect(contextValueFor(session({ awaitingPermission: true }))).toBe("session-awaiting")
  })
  it("session-awaiting-question when awaitingInput carries a question — the answer button's gate", () => {
    expect(
      contextValueFor(session({ awaitingInput: true, awaitingQuestion: { text: "q?", source: "heuristic" } })),
    ).toBe("session-awaiting-question")
    // The suffixed forms the treeContextValueFor layer must still produce.
    expect(
      treeContextValueFor(session({ awaitingInput: true, awaitingQuestion: { text: "q?", source: "heuristic" } }), true),
    ).toBe("session-awaiting-question-watched")
  })
  it("session-done for exited/killed/error regardless of awaiting flags", () => {
    expect(contextValueFor(session({ status: "exited" }))).toBe("session-done")
    expect(contextValueFor(session({ status: "killed" }))).toBe("session-done")
    expect(contextValueFor(session({ status: "error" }))).toBe("session-done")
  })
  it("session-interrupted for a daemon-restart ghost (killed + endedReason)", () => {
    expect(
      contextValueFor(session({ status: "killed", endedReason: "daemon-restart" })),
    ).toBe("session-interrupted")
  })
  it("session-done for a plain user-killed row (no daemon-restart reason)", () => {
    expect(contextValueFor(session({ status: "killed" }))).toBe("session-done")
  })
})

describe("isResumableInPlace", () => {
  it("is true for an agent-cli row killed by a daemon restart", () => {
    expect(
      isResumableInPlace(session({ status: "killed", endedReason: "daemon-restart" })),
    ).toBe(true)
  })
  it("is true whether or not the turn was interrupted (idle-at-death still resumable)", () => {
    // killedMidTurn only drives the banner; both are resumable in place.
    expect(
      isResumableInPlace(
        session({ status: "killed", endedReason: "daemon-restart", killedMidTurn: false }),
      ),
    ).toBe(true)
    expect(
      isResumableInPlace(
        session({ status: "killed", endedReason: "daemon-restart", killedMidTurn: true }),
      ),
    ).toBe(true)
  })
  it("is false for exited / error / plain user-killed terminal rows", () => {
    expect(isResumableInPlace(session({ status: "exited" }))).toBe(false)
    expect(isResumableInPlace(session({ status: "error" }))).toBe(false)
    expect(isResumableInPlace(session({ status: "killed" }))).toBe(false)
  })
  it("is false for a live/starting/awaiting session", () => {
    expect(isResumableInPlace(session({ status: "running" }))).toBe(false)
    expect(isResumableInPlace(session({ status: "starting" }))).toBe(false)
  })
  it("is false for a PTY row — a raw screen/shell can't be resumed in place", () => {
    expect(
      isResumableInPlace(
        session({ status: "killed", endedReason: "daemon-restart", pty: true }),
      ),
    ).toBe(false)
  })
  it("is false for a non-agent-cli kind (terminal/command) even after a daemon restart", () => {
    expect(
      isResumableInPlace(
        session({ kind: "terminal", status: "killed", endedReason: "daemon-restart" }),
      ),
    ).toBe(false)
    expect(
      isResumableInPlace(
        session({ kind: "command", status: "killed", endedReason: "daemon-restart" }),
      ),
    ).toBe(false)
  })
})

describe("treeContextValueFor", () => {
  it("matches contextValueFor unsuffixed when not archived", () => {
    expect(treeContextValueFor(session({ status: "exited" }))).toBe("session-done")
    expect(treeContextValueFor(session({ status: "running" }))).toBe("session-live")
  })
  it("suffixes -archived when archived — package.json's menu `when` clauses tolerate this on every terminal-session action except archive/unarchive themselves", () => {
    expect(treeContextValueFor(session({ status: "exited", archived: true }))).toBe(
      "session-done-archived",
    )
  })
  it("appends -watched AFTER any -archived suffix when watched", () => {
    expect(treeContextValueFor(session({ status: "running" }), true)).toBe("session-live-watched")
    expect(treeContextValueFor(session({ awaitingInput: true }), true)).toBe(
      "session-awaiting-watched",
    )
    expect(treeContextValueFor(session({ status: "exited", archived: true }), true)).toBe(
      "session-done-archived-watched",
    )
    // Unwatched (or unspecified) rows are byte-identical to before.
    expect(treeContextValueFor(session({ status: "running" }), false)).toBe("session-live")
  })
  it("inserts -continued between the status and -archived/-watched on a continuation row", () => {
    expect(treeContextValueFor(session({ status: "running", continuedFrom: "prev" }))).toBe(
      "session-live-continued",
    )
    expect(
      treeContextValueFor(
        session({ status: "exited", continuedFrom: "prev", archived: true }),
        true,
      ),
    ).toBe("session-done-continued-archived-watched")
    // A base row (no continuedFrom) stays byte-identical to before.
    expect(treeContextValueFor(session({ status: "running" }))).toBe("session-live")
  })
})

describe("withArchivedTag", () => {
  it("passes the description through unchanged when not archived", () => {
    expect(withArchivedTag("ws · 2h ago", false)).toBe("ws · 2h ago")
    expect(withArchivedTag("ws · 2h ago", undefined)).toBe("ws · 2h ago")
  })
  it("appends an archived tag to a non-empty description", () => {
    expect(withArchivedTag("ws · 2h ago", true)).toBe("ws · 2h ago · archived")
  })
  it("falls back to bare 'archived' when there's nothing else to show", () => {
    expect(withArchivedTag("", true)).toBe("archived")
  })
})

describe("contextPercent", () => {
  it("rounds used/size to a percentage", () => {
    expect(contextPercent(50_000, 200_000)).toBe("25%")
  })
  it("returns undefined when either value is missing", () => {
    expect(contextPercent(undefined, 200_000)).toBeUndefined()
    expect(contextPercent(50_000, undefined)).toBeUndefined()
  })
  it("returns undefined for a zero/negative size", () => {
    expect(contextPercent(1, 0)).toBeUndefined()
  })
})

describe("tooltipFieldsFor", () => {
  it("always includes id, pid, startedAt", () => {
    const fields = tooltipFieldsFor(session())
    expect(fields).toEqual(
      expect.arrayContaining([
        { label: "id", value: "s1" },
        { label: "pid", value: "123" },
        { label: "startedAt", value: "2026-01-01T00:00:00Z" },
      ]),
    )
  })
  it("renders a null pid as an em dash", () => {
    const fields = tooltipFieldsFor(session({ pid: null }))
    expect(fields).toContainEqual({ label: "pid", value: "—" })
  })
  it("includes cwd only when set", () => {
    expect(tooltipFieldsFor(session({ cwd: undefined }))).not.toContainEqual(
      expect.objectContaining({ label: "cwd" }),
    )
    expect(tooltipFieldsFor(session({ cwd: "/tmp/x" }))).toContainEqual({ label: "cwd", value: "/tmp/x" })
  })
  it("shows the full worktree path (with generation id when present)", () => {
    expect(
      tooltipFieldsFor(session({ worktreePath: "/repo/.worktrees/wt-a", worktreeId: "gen-7" })),
    ).toContainEqual({ label: "worktree", value: "/repo/.worktrees/wt-a (gen-7)" })
    expect(tooltipFieldsFor(session({ worktreePath: "/repo/.worktrees/wt-a" }))).toContainEqual({
      label: "worktree",
      value: "/repo/.worktrees/wt-a",
    })
  })
  it("reports `in-place` isolation when there is no worktree", () => {
    const fields = tooltipFieldsFor(session({ worktreePath: undefined }))
    expect(fields).toContainEqual({ label: "isolation", value: "in-place" })
    expect(fields).not.toContainEqual(expect.objectContaining({ label: "worktree" }))
  })
  it("formats cost to 4 decimal places", () => {
    expect(tooltipFieldsFor(session({ costUsd: 0.1 }))).toContainEqual({ label: "cost", value: "$0.1000" })
  })
  it("carries a bg-tasks-pending row only when background work is outstanding", () => {
    expect(tooltipFieldsFor(session({ pendingBgTasks: 2 }))).toContainEqual({
      label: "bg tasks pending",
      value: "2",
    })
    expect(tooltipFieldsFor(session({ pendingBgTasks: 0 }))).not.toContainEqual(
      expect.objectContaining({ label: "bg tasks pending" }),
    )
    expect(tooltipFieldsFor(session())).not.toContainEqual(
      expect.objectContaining({ label: "bg tasks pending" }),
    )
  })
  it("carries a last-turn-errored row only when the adapter's own last turn reported failure", () => {
    expect(tooltipFieldsFor(session({ lastTurnErroredAt: "2026-01-01T00:05:00Z" }))).toContainEqual({
      label: "last turn errored",
      value: "2026-01-01T00:05:00Z",
    })
    expect(tooltipFieldsFor(session())).not.toContainEqual(
      expect.objectContaining({ label: "last turn errored" }),
    )
  })
  it("formats tokens in/out together, defaulting missing side to 0", () => {
    expect(tooltipFieldsFor(session({ tokensIn: 10 }))).toContainEqual({
      label: "tokens",
      value: "10 in / 0 out",
    })
  })
  it("formats context usage as a percent + raw fraction", () => {
    expect(tooltipFieldsFor(session({ contextUsed: 10, contextSize: 100 }))).toContainEqual({
      label: "context",
      value: "10% (10/100)",
    })
  })
  const hasBlockedOn = (s: SessionDescriptor): boolean =>
    tooltipFieldsFor(s).some(f => f.label === "blockedOn")

  it("includes blockedOn while the session is actually taking a turn", () => {
    expect(
      tooltipFieldsFor(session({ blockedOn: "subagent", status: "running", busy: true })),
    ).toContainEqual({ label: "blockedOn", value: "subagent" })
  })

  it("omits blockedOn when unset", () => {
    expect(hasBlockedOn(session())).toBe(false)
  })

  it("omits a stale blockedOn on a killed session — a dead session is blocked on nothing", () => {
    // Exactly the descriptor the daemon leaves behind when a session is killed
    // mid-tool-call: the turn's finally never runs, so busy/blockedOn survive
    // the kill. The tree must not repeat that claim.
    expect(hasBlockedOn(session({ status: "killed", busy: true, blockedOn: "command" }))).toBe(false)
  })

  it("omits blockedOn on a live but idle session", () => {
    expect(hasBlockedOn(session({ status: "running", busy: false, blockedOn: "command" }))).toBe(false)
  })
})

describe("compareSessions", () => {
  it("running sessions sort before terminal sessions", () => {
    const running = session({ id: "r", status: "running" })
    const done = session({ id: "d", status: "exited" })
    expect(compareSessions(running, done)).toBeLessThan(0)
    expect(compareSessions(done, running)).toBeGreaterThan(0)
  })
  it("within the same running-ness, sorts by most recent activity desc", () => {
    const activeNow = session({ id: "a", startedAt: "2026-01-01T00:00:00Z", lastActivityAt: "2026-01-02T00:00:00Z" })
    const stale = session({ id: "b", startedAt: "2026-01-02T00:00:00Z", lastActivityAt: "2026-01-01T00:00:00Z" })
    expect(compareSessions(activeNow, stale)).toBeLessThan(0)
    expect(compareSessions(stale, activeNow)).toBeGreaterThan(0)
  })
  it("falls back to startedAt when no activity timestamps are present", () => {
    const older = session({ id: "a", startedAt: "2026-01-01T00:00:00Z" })
    const newer = session({ id: "b", startedAt: "2026-01-02T00:00:00Z" })
    expect(compareSessions(newer, older)).toBeLessThan(0)
    expect(compareSessions(older, newer)).toBeGreaterThan(0)
  })
  it("falls back to id for a deterministic total order when timestamps tie", () => {
    const a = session({ id: "a", startedAt: "2026-01-01T00:00:00Z", lastActivityAt: "2026-01-02T00:00:00Z" })
    const b = session({ id: "b", startedAt: "2026-01-01T00:00:00Z", lastActivityAt: "2026-01-02T00:00:00Z" })
    expect(compareSessions(a, b)).not.toBe(0)
    expect(compareSessions(b, a)).toBe(-compareSessions(a, b))
  })
})

describe("collapseResumeChains", () => {
  it("is the identity when no session has resumedFrom", () => {
    const sessions = [session({ id: "a" }), session({ id: "b" })]
    expect(collapseResumeChains(sessions)).toEqual(sessions)
  })

  it("hides a predecessor a still-listed session resumed from (two-hop)", () => {
    const collapsed = collapseResumeChains([
      session({ id: "a" }),
      session({ id: "b", resumedFrom: "a" }),
    ])
    expect(collapsed.map(s => s.id)).toEqual(["b"])
  })

  it("transitively hides both predecessors of a three-hop chain (A→B→C)", () => {
    const collapsed = collapseResumeChains([
      session({ id: "a" }),
      session({ id: "b", resumedFrom: "a" }),
      session({ id: "c", resumedFrom: "b" }),
    ])
    expect(collapsed.map(s => s.id)).toEqual(["c"])
  })

  it("keeps a predecessor visible when its successor is absent from the list (filtered/archived)", () => {
    // "b" (which resumed from "a") isn't in this list at all — e.g. it's
    // archived and the caller's archived-filter already excluded it.
    const collapsed = collapseResumeChains([session({ id: "a" })])
    expect(collapsed.map(s => s.id)).toEqual(["a"])
  })

  it("ignores a resumedFrom pointing at an id not in the list — the tail stays", () => {
    const collapsed = collapseResumeChains([session({ id: "b", resumedFrom: "ghost" })])
    expect(collapsed.map(s => s.id)).toEqual(["b"])
  })

  it("does not touch unrelated sessions in a mixed list", () => {
    const collapsed = collapseResumeChains([
      session({ id: "a" }),
      session({ id: "b", resumedFrom: "a" }),
      session({ id: "unrelated" }),
    ])
    expect(collapsed.map(s => s.id).sort()).toEqual(["b", "unrelated"])
  })
})

describe("buildSessionTree", () => {
  it("groups roots (no parentSessionId) at the top level", () => {
    const tree = buildSessionTree([session({ id: "a" }), session({ id: "b" })])
    expect(tree.map(n => n.session.id).sort()).toEqual(["a", "b"])
    expect(tree.every(n => n.children.length === 0)).toBe(true)
  })

  it("nests children under their parentSessionId", () => {
    const tree = buildSessionTree([
      session({ id: "parent", startedAt: "2026-01-01T00:00:00Z" }),
      session({ id: "child", parentSessionId: "parent", startedAt: "2026-01-01T01:00:00Z" }),
    ])
    expect(tree).toHaveLength(1)
    expect(tree[0]?.session.id).toBe("parent")
    expect(tree[0]?.children).toHaveLength(1)
    expect(tree[0]?.children[0]?.session.id).toBe("child")
  })

  it("treats a dangling parentSessionId (parent absent) as a root", () => {
    const tree = buildSessionTree([session({ id: "orphan", parentSessionId: "ghost" })])
    expect(tree.map(n => n.session.id)).toEqual(["orphan"])
  })

  it("sorts roots running-first then startedAt desc", () => {
    const tree = buildSessionTree([
      session({ id: "old-done", status: "exited", startedAt: "2026-01-01T00:00:00Z" }),
      session({ id: "new-running", status: "running", startedAt: "2026-01-01T00:00:00Z" }),
      session({ id: "newer-running", status: "running", startedAt: "2026-01-02T00:00:00Z" }),
      session({ id: "new-done", status: "exited", startedAt: "2026-01-03T00:00:00Z" }),
    ])
    expect(tree.map(n => n.session.id)).toEqual(["newer-running", "new-running", "new-done", "old-done"])
  })

  it("sorts a parent's children independently of siblings", () => {
    const tree = buildSessionTree([
      session({ id: "parent", startedAt: "2026-01-01T00:00:00Z" }),
      session({ id: "child-old", parentSessionId: "parent", startedAt: "2026-01-01T00:00:00Z" }),
      session({ id: "child-new", parentSessionId: "parent", startedAt: "2026-01-02T00:00:00Z" }),
    ])
    expect(tree[0]?.children.map(n => n.session.id)).toEqual(["child-new", "child-old"])
  })

  it("skips descriptors without an id", () => {
    const tree = buildSessionTree([{ ...session(), id: "" } as SessionDescriptor])
    expect(tree).toEqual([])
  })
})

describe("bucketFor", () => {
  const now = Date.parse("2026-01-10T00:00:00Z")

  it("recent for a session started within the last 24h", () => {
    expect(bucketFor(session({ startedAt: "2026-01-09T06:00:00Z" }), now)).toBe("recent")
  })
  it("older for a session started just over 24h ago", () => {
    expect(bucketFor(session({ startedAt: "2026-01-08T23:59:00Z" }), now)).toBe("older")
  })
  it("older for a session started days ago", () => {
    expect(bucketFor(session({ startedAt: "2026-01-02T00:00:00Z" }), now)).toBe("older")
  })
  it("older for an unparsable startedAt", () => {
    expect(bucketFor(session({ startedAt: "not-a-date" }), now)).toBe("older")
  })
})

describe("buildSessionRows", () => {
  const now = Date.parse("2026-01-10T00:00:00Z")

  const isSeparator = (n: TreeNode): n is SeparatorNode => "kind" in n && n.kind === "separator"
  /** Row ids top-to-bottom, with the divider rendered as "—". */
  const ids = (nodes: TreeNode[]): string[] =>
    nodes.map(n => (isSeparator(n) ? "—" : n.session.id))

  it("lists sessions flat with a single divider between recent and older", () => {
    const nodes = buildSessionRows(
      [
        session({ id: "recent", startedAt: "2026-01-09T12:00:00Z" }),
        session({ id: "stale", startedAt: "2025-12-01T00:00:00Z" }),
      ],
      now,
    )
    expect(ids(nodes)).toEqual(["recent", "—", "stale"])
    expect((nodes[1] as SeparatorNode).id).toBe(SEPARATOR_ID)
    expect((nodes[1] as SeparatorNode).label).toContain("older than 24h")
  })

  it("omits the divider when every session is recent — a rule with nothing below it separates nothing", () => {
    const nodes = buildSessionRows(
      [
        session({ id: "a", startedAt: "2026-01-09T12:00:00Z" }),
        session({ id: "b", startedAt: "2026-01-09T18:00:00Z" }),
      ],
      now,
    )
    expect(ids(nodes)).toEqual(["b", "a"])
  })

  it("omits the divider when every session is older", () => {
    const nodes = buildSessionRows(
      [
        session({ id: "a", startedAt: "2025-12-01T00:00:00Z" }),
        session({ id: "b", startedAt: "2025-11-01T00:00:00Z" }),
      ],
      now,
    )
    expect(ids(nodes)).toEqual(["a", "b"])
  })

  it("keeps an orchestrator subtree intact under its root (a child never migrates across the divider)", () => {
    const nodes = buildSessionRows(
      [
        session({ id: "parent", startedAt: "2026-01-09T12:00:00Z" }),
        session({ id: "child", parentSessionId: "parent", startedAt: "2025-01-01T00:00:00Z" }),
      ],
      now,
    )
    // The stale child stays nested under its recent parent — no divider, since
    // nothing sits at the top level on the older side.
    expect(ids(nodes)).toEqual(["parent"])
    const parent = nodes[0] as SessionNode
    expect(parent.children.map(n => n.session.id)).toEqual(["child"])
  })

  it("sorts running sessions above idle ones within the recent side", () => {
    const nodes = buildSessionRows(
      [
        session({ id: "idle", status: "exited", startedAt: "2026-01-09T20:00:00Z" }),
        session({ id: "live", status: "running", startedAt: "2026-01-09T01:00:00Z" }),
      ],
      now,
    )
    expect(ids(nodes)).toEqual(["live", "idle"])
  })

  it("returns no rows for an empty session list", () => {
    expect(buildSessionRows([], now)).toEqual([])
  })
})

describe("stall detection", () => {
  // The real descriptor from sess_be75fcdd: the agent emitted its last
  // text-delta + usage_update at 21:28 and never sent turn-end, so the daemon
  // still awaits a turn that will never finish and busy stays true forever.
  const stuck = (over: Partial<SessionDescriptor> = {}): SessionDescriptor =>
    session({
      status: "running",
      busy: true,
      lastActivityAt: "2026-07-15T21:28:27.011Z",
      lastOutputAt: "2026-07-15T21:28:27.002Z",
      ...over,
    })
  const now = Date.parse("2026-07-16T17:28:27.011Z") // exactly 20h after lastActivityAt

  it("reports the silence of a busy session", () => {
    expect(silentForMs(stuck(), now)).toBe(20 * 60 * 60 * 1000)
    expect(formatDuration(silentForMs(stuck(), now) ?? 0)).toBe("20h")
    expect(isStalled(stuck(), now)).toBe(true)
  })

  it("does not call a busy-but-chatty session stalled", () => {
    const live = stuck({ lastActivityAt: new Date(now - 5_000).toISOString() })
    expect(isStalled(live, now)).toBe(false)
  })

  it("gives a long tool call room — silence under the threshold is not a stall", () => {
    const building = stuck({ lastActivityAt: new Date(now - (STALL_AFTER_MS - 1_000)).toISOString() })
    expect(isStalled(building, now)).toBe(false)
  })

  it("repaints far more often than it takes to stall — silence must not need an unrelated event to surface", () => {
    // The tree renders every row against `now`, and the store only reports
    // sessions that CHANGED. A stall is the absence of change, so detection
    // rides entirely on this tick; if it were ever slower than the threshold,
    // a wedged session could sit unflagged for a full repaint period.
    expect(TREE_REPAINT_INTERVAL_MS).toBeLessThan(STALL_AFTER_MS)
    expect(TREE_REPAINT_INTERVAL_MS).toBeGreaterThan(0)
  })

  it("reports nothing for an idle or terminal session — only a turn can stall", () => {
    expect(silentForMs(stuck({ busy: false }), now)).toBeUndefined()
    expect(silentForMs(stuck({ status: "killed" }), now)).toBeUndefined()
    expect(isStalled(stuck({ status: "killed" }), now)).toBe(false)
  })

  it("falls back to lastOutputAt, and reports nothing when neither timestamp exists", () => {
    const noActivity = stuck({ lastActivityAt: undefined })
    expect(formatDuration(silentForMs(noActivity, now) ?? 0)).toBe("20h")
    expect(silentForMs(stuck({ lastActivityAt: undefined, lastOutputAt: undefined }), now)).toBeUndefined()
  })

  it("swaps the spinner for a warning — the spinner claiming a wedged session works IS the bug", () => {
    expect(iconFor(stuck(), now)).toEqual({ id: "warning", color: "warning" })
    // Without `now` the wall clock applies: the fixture went quiet long ago.
    expect(iconFor(stuck())).toEqual({ id: "warning", color: "warning" })
    // A healthy busy session still spins.
    expect(iconFor(stuck({ lastActivityAt: new Date(now - 1_000).toISOString() }), now)).toEqual({
      id: "loading~spin",
    })
  })

  it("awaiting-input still outranks a stall — it needs the user, not a diagnosis", () => {
    expect(iconFor(stuck(ASKING), now)).toEqual({ id: "question", color: "warning" })
  })
})

describe("formatDuration", () => {
  it("scales the unit to the magnitude", () => {
    expect(formatDuration(45_000)).toBe("45s")
    expect(formatDuration(12 * 60_000)).toBe("12min")
    expect(formatDuration(3 * 3_600_000)).toBe("3h")
    expect(formatDuration(2 * 86_400_000)).toBe("2d")
  })
})

describe("subtreeBusiestActivity — collapsed parent inherits busiest descendant (#session-visibility)", () => {
  const node = (over: Partial<SessionDescriptor>, children: SessionNode[] = []): SessionNode => ({
    session: session(over),
    children,
  })

  it("a quiet parent inherits a mid-turn grandchild's 'working'", () => {
    const tree = node({ id: "root", busy: false }, [
      node({ id: "mid", busy: false }, [node({ id: "leaf", busy: true })]),
    ])
    expect(subtreeBusiestActivity(tree)).toBe("working")
  })

  it("busy outranks a deeper awaiting descendant (approved precedence)", () => {
    const tree = node({ id: "root", busy: false }, [
      node({ id: "a", busy: true }),
      node({ id: "b", awaitingInput: true }),
    ])
    expect(subtreeBusiestActivity(tree)).toBe("working")
  })

  it("a leaf keeps its own activity", () => {
    expect(subtreeBusiestActivity(node({ id: "solo", busy: false }))).toBe("idle")
  })

  it("parked-bg outranks idle but loses to working/stalled/needs-you", () => {
    // A collapsed parent whose loudest descendant parked with bg tasks pending
    // must surface that, not plain idle.
    const parkedLeaf = node({ id: "root", busy: false }, [
      node({ id: "a", busy: false, pendingBgTasks: 1 }),
      node({ id: "b", busy: false }),
    ])
    expect(subtreeBusiestActivity(parkedLeaf)).toBe("parked-bg")
    // …but a working child still wins.
    const workingChild = node({ id: "root", busy: false }, [
      node({ id: "a", busy: false, pendingBgTasks: 1 }),
      node({ id: "b", busy: true }),
    ])
    expect(subtreeBusiestActivity(workingChild)).toBe("working")
  })
})
