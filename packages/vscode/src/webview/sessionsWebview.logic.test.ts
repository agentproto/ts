import { describe, expect, it } from "vitest"

import { countSessions } from "@agentproto/runtime/session-status"

import type { SessionSummary, WorkspacesConfig } from "../client/types.js"
import {
  autoGroupOf,
  buildFocusViewModel,
  buildSessionsWebviewModel,
  collapseCronRuns,
  comparePinned,
  cronJobIdOf,
  defaultExpandedFor,
  focusTreeRows,
  formatCost,
  gateApproved,
  isSystemPreviewLine,
  laneOf,
  missionCountsText,
  missionSummaryFor,
  movePinnedId,
  nestByLineage,
  previewTextFor,
  relativeLuminance,
  ROW_STATUS_RANK,
  rowActionFor,
  sectionFor,
  stallTooltipFor,
  stripMarkdownToText,
  subtreeRollup,
  summaryTextFor,
  UNASSIGNED_COLOR_INDEX,
  UNASSIGNED_SLUG,
  webviewRowStatus,
  WORKSPACE_PALETTE,
  workspaceColorFor,
  type PinnedOrderSubject,
  type WebviewRow,
  type WebviewRowStatus,
} from "./sessionsWebview.logic.js"

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "s1",
    kind: "agent-cli",
    workspaceSlug: "ws",
    command: "claude-code --print",
    pid: 123,
    status: "running",
    startedAt: "2026-01-01T23:00:00Z",
    ...over,
  }
}

const studioConfig: WorkspacesConfig = {
  version: 1,
  workspaces: [{ slug: "studio", path: "/Code/studio", addedAt: "", updatedAt: "", label: "Demo App" }],
}

const multiConfig: WorkspacesConfig = {
  version: 1,
  workspaces: [
    { slug: "studio", path: "/Code/studio", addedAt: "", updatedAt: "", label: "Demo App" },
    { slug: "other", path: "/Code/other", addedAt: "", updatedAt: "", label: "Other Project" },
  ],
}

const NOW = Date.parse("2026-01-02T00:00:00Z")

/** Default opts: agents lane, all projects, no search. */
function opts(over: Partial<Parameters<typeof buildSessionsWebviewModel>[2]> = {}) {
  return { lane: "agents" as const, project: null, search: "", now: NOW, ...over }
}

describe("formatCost", () => {
  it("formats a positive cost to two decimals with a leading $", () => {
    expect(formatCost(1.2449)).toBe("$1.24")
    expect(formatCost(0.9)).toBe("$0.90")
  })
  it("renders nothing for zero, negative, or missing cost", () => {
    expect(formatCost(0)).toBeUndefined()
    expect(formatCost(-1)).toBeUndefined()
    expect(formatCost(undefined)).toBeUndefined()
  })
})

describe("previewTextFor (item 1: genuine, single-line, markdown-free preview)", () => {
  it("skips the daemon's context-continuity / system bookkeeping line", () => {
    expect(
      previewTextFor({
        activitySummary: {
          text: "[context] context at 69% — waiting for user decision (continue fresh…)",
          state: "en attente",
          at: "",
        },
      }),
    ).toBeUndefined()
    // Un-tagged continuity phrasing is caught too.
    expect(
      previewTextFor({ activitySummary: { text: "context at 88% — waiting for user decision", state: "", at: "" } }),
    ).toBeUndefined()
  })

  it("strips markdown to a single plain line", () => {
    expect(
      previewTextFor({
        activitySummary: { text: "Edited **sessionsWebviewPanel.ts** and ran `pnpm test`", state: "", at: "" },
      }),
    ).toBe("Edited sessionsWebviewPanel.ts and ran pnpm test")
    expect(
      previewTextFor({ activitySummary: { text: "Opened [the PR](https://x/y)\n\nnext step", state: "", at: "" } }),
    ).toBe("Opened the PR next step")
  })

  it("truncates a long preview to one clamped line", () => {
    const long = "a".repeat(200)
    const preview = previewTextFor({ activitySummary: { text: long, state: "", at: "" } })!
    expect(preview.length).toBeLessThanOrEqual(72)
    expect(preview.endsWith("…")).toBe(true)
  })

  it("returns undefined when there is no activity summary at all", () => {
    expect(previewTextFor({})).toBeUndefined()
    expect(previewTextFor({ activitySummary: { text: "   ", state: "", at: "" } })).toBeUndefined()
  })

  it("does not swallow a genuine message that merely mentions context", () => {
    expect(
      previewTextFor({ activitySummary: { text: "Refactored the context provider hook", state: "", at: "" } }),
    ).toBe("Refactored the context provider hook")
  })
})

describe("isSystemPreviewLine / stripMarkdownToText", () => {
  it("flags tagged and continuity lines only", () => {
    expect(isSystemPreviewLine("[system] booting adapter")).toBe(true)
    expect(isSystemPreviewLine("[continuity] checkpoint saved")).toBe(true)
    expect(isSystemPreviewLine("continue fresh in a new session")).toBe(true)
    expect(isSystemPreviewLine("Wrote the report")).toBe(false)
  })
  it("flattens emphasis, code, headings and lists", () => {
    expect(stripMarkdownToText("# Title\n- **one**\n- `two`")).toBe("Title one two")
  })
})

describe("nestByLineage (item 6: subagents under their spawner)", () => {
  const row = (id: string, parentSessionId?: string): WebviewRow =>
    ({ id, depth: 0, session: session({ id, parentSessionId }) }) as unknown as WebviewRow

  it("stacks children under their parent with increasing depth", () => {
    const rows = [row("root"), row("child-a", "root"), row("grandchild", "child-a"), row("child-b", "root")]
    const nested = nestByLineage(rows)
    expect(nested.map(r => [r.id, r.depth])).toEqual([
      ["root", 0],
      ["child-a", 1],
      ["grandchild", 2],
      ["child-b", 1],
    ])
  })

  it("treats a child whose parent is absent from the bucket as a root", () => {
    const rows = [row("orphan", "missing-parent"), row("plain")]
    const nested = nestByLineage(rows)
    expect(nested.map(r => [r.id, r.depth])).toEqual([
      ["orphan", 0],
      ["plain", 0],
    ])
  })
})

describe("subtreeRollup (row disclosure triangle + collapsed-dot rollup)", () => {
  const row = (id: string, depth: number, status: WebviewRowStatus): WebviewRow =>
    ({ id, depth, status, session: session({ id }) }) as unknown as WebviewRow

  it("reports no children and its own status for a leaf row", () => {
    const rows = [row("root", 0, "idle"), row("sibling", 0, "working")]
    expect(subtreeRollup(rows, 0)).toEqual({ hasChildren: false, status: "idle" })
  })

  it("rolls up the busier status from a direct child", () => {
    const rows = [row("root", 0, "idle"), row("child", 1, "working")]
    expect(subtreeRollup(rows, 0)).toEqual({ hasChildren: true, status: "working" })
  })

  it("stops the walk at the next row whose depth is back at or below the root's", () => {
    const rows = [row("root", 0, "idle"), row("child", 1, "idle"), row("sibling", 0, "working")]
    // "sibling" is a following root, not a descendant — it must not leak into the rollup.
    expect(subtreeRollup(rows, 0)).toEqual({ hasChildren: true, status: "idle" })
  })

  it("walks a 2+-level grandchild subtree for the busiest state anywhere below", () => {
    const rows = [
      row("root", 0, "idle"),
      row("child", 1, "idle"),
      row("grandchild", 2, "awaiting"),
      row("other-root", 0, "working"),
    ]
    expect(subtreeRollup(rows, 0)).toEqual({ hasChildren: true, status: "awaiting" })
    // A non-root index rolls up its OWN subtree only — "child" sees the
    // grandchild below it, "other-root" (a separate top-level row) sees nothing.
    expect(subtreeRollup(rows, 1)).toEqual({ hasChildren: true, status: "awaiting" })
    expect(subtreeRollup(rows, 3)).toEqual({ hasChildren: false, status: "working" })
  })
})

describe("defaultExpandedFor (a live subtree is never folded out of sight)", () => {
  it("opens a subtree that holds live work", () => {
    for (const status of ["working", "starting", "delegating", "awaiting", "stalled", "errored-turn"] as const) {
      expect(defaultExpandedFor(status)).toBe(true)
    }
  })

  it("keeps a quiet or finished subtree folded", () => {
    for (const status of ["idle", "parked", "bg-unwatched", "waiting-passive", "idle-awaiting", "failed", "stopped", "done"] as const) {
      expect(defaultExpandedFor(status)).toBe(false)
    }
  })
})

describe("webviewRowStatus", () => {
  it("presents a status=starting session as its own 'starting' row state, not 'working'", () => {
    expect(webviewRowStatus(session({ status: "starting" }))).toBe("starting")
  })

  it("never outranks a busy session: starting only refines the classifier's 'working' fold", () => {
    // Once the agent is up and a turn is in flight, the row is busy again.
    expect(webviewRowStatus(session({ status: "running", busy: true }))).toBe("working")
  })

  it("ranks starting below working but above delegating", () => {
    expect(ROW_STATUS_RANK.starting).toBeGreaterThan(ROW_STATUS_RANK.delegating)
    expect(ROW_STATUS_RANK.starting).toBeLessThan(ROW_STATUS_RANK.working)
  })
  it("maps each tree activity to its own row status", () => {
    // `awaitingInput` with a question → the alarm row.
    expect(
      webviewRowStatus(session({ awaitingInput: true, awaitingQuestion: { text: "q?", source: "heuristic" } })),
    ).toBe("awaiting")
    // `awaitingInput` with NO question is parked, not blocked — its own calm status.
    expect(webviewRowStatus(session({ awaitingInput: true }))).toBe("idle-awaiting")
    expect(webviewRowStatus(session({ status: "starting" }))).toBe("starting")
    expect(webviewRowStatus(session({ busy: true }))).toBe("working")
    expect(webviewRowStatus(session({ busy: false }))).toBe("idle")
    expect(webviewRowStatus(session({ status: "exited" }))).toBe("done")
    expect(webviewRowStatus(session({ status: "killed", killedMidTurn: true }))).toBe("stopped")
    expect(webviewRowStatus(session({ status: "error" }))).toBe("failed")
  })

  it("marks a busy but silent session as stalled", () => {
    const stalled = session({ busy: true, lastActivityAt: "2026-01-01T23:00:00Z" })
    expect(webviewRowStatus(stalled, NOW)).toBe("stalled")
  })

  it("keeps a just-finished session 'working' inside the grace window (running presence)", () => {
    // lastActivityAt 10s before NOW → still inside the default 60s grace window,
    // so the row stays in the Running section rather than sinking instantly to
    // Quiet. Newer-than-NOW timestamps in the fixture avoid the stall branch.
    const fresh = session({ busy: false, lastActivityAt: "2026-01-02T00:00:00Z" })
    expect(webviewRowStatus(fresh, NOW)).toBe("working")
  })

  it("settles a just-finished session to idle once the grace window has elapsed", () => {
    // Same shape, but the last event sits 5min back — past the default 60s.
    const stale = session({ busy: false, lastActivityAt: "2026-01-01T23:55:00Z" })
    expect(webviewRowStatus(stale, NOW)).toBe("idle")
  })

  it("honours a configured (non-default) grace window", () => {
    // 5min back is past the default 60s but inside a configured 600s window.
    const fiveMinAgo = session({ busy: false, lastActivityAt: "2026-01-01T23:55:00Z" })
    expect(webviewRowStatus(fiveMinAgo, NOW, 600)).toBe("working")
  })

  it("refines an idle session with a busy subtree into 'delegating' (#session-visibility)", () => {
    expect(webviewRowStatus(session({ busy: false, childrenBusy: 2 }))).toBe("delegating")
    // Only refines idle — a working session stays working, and a
    // question-awaiting session stays awaiting.
    expect(webviewRowStatus(session({ busy: true, childrenBusy: 2 }))).toBe("working")
    expect(
      webviewRowStatus(session({ awaitingInput: true, awaitingQuestion: { text: "q?", source: "heuristic" }, childrenBusy: 2 })),
    ).toBe("awaiting")
    // Busy sub-agents outrank a bare awaitingInput: the parent is delegating.
    expect(webviewRowStatus(session({ awaitingInput: true, childrenBusy: 2 }))).toBe("delegating")
  })

  it("refines an idle, supervised session into 'parked'; delegating outranks parked", () => {
    expect(webviewRowStatus(session({ busy: false, watchers: 1 }))).toBe("parked")
    // A busy subtree wins over a mere waiter.
    expect(webviewRowStatus(session({ busy: false, childrenBusy: 1, watchers: 1 }))).toBe("delegating")
  })

  it("renders a session parked with background tasks pending as its own 'bg-unwatched' status", () => {
    // parked-bg gets its own dedicated row status (drives the dot color and
    // the pulsing bg-tasks dot) even though it shares the Quiet section with
    // plain idle/parked rows.
    expect(webviewRowStatus(session({ busy: false, pendingBgTasks: 2 }))).toBe("bg-unwatched")
    // A busy session with leftover bg tasks is still working.
    expect(webviewRowStatus(session({ busy: true, pendingBgTasks: 2 }))).toBe("working")
    // Absent/zero tolerate the older daemon.
    expect(webviewRowStatus(session({ busy: false }))).toBe("idle")
    expect(webviewRowStatus(session({ busy: false, pendingBgTasks: 0 }))).toBe("idle")
  })

  it("keeps 'parked' (watcher-idle) and 'bg-unwatched' (bg-task-idle) as distinct statuses", () => {
    // A supervisor watching an idle session with NO bg tasks is still "parked".
    expect(webviewRowStatus(session({ busy: false, watchers: 1, pendingBgTasks: 0 }))).toBe("parked")
    // A session with pending bg tasks reads "bg-unwatched" even if also watched —
    // the bg-task tell outranks the plain watcher tell in the classifier's precedence.
    expect(webviewRowStatus(session({ busy: false, watchers: 1, pendingBgTasks: 2 }))).toBe("bg-unwatched")
  })
})

describe("rowActionFor", () => {
  it("offers stop for live sessions", () => {
    expect(rowActionFor(session({ status: "running" }))).toBe("stop")
    expect(rowActionFor(session({ status: "starting" }))).toBe("stop")
  })
  it("offers archive for terminal non-archived sessions", () => {
    expect(rowActionFor(session({ status: "exited" }))).toBe("archive")
    expect(rowActionFor(session({ status: "error" }))).toBe("archive")
  })
  it("offers unarchive for archived sessions regardless of status", () => {
    expect(rowActionFor(session({ status: "exited", archived: true }))).toBe("unarchive")
  })
  it("offers no action for pending sessions", () => {
    expect(rowActionFor(session({ id: "pending:1", status: "starting" }))).toBeUndefined()
  })
})

describe("workspaceColorFor", () => {
  it("returns a stable color for a given slug", () => {
    expect(workspaceColorFor("studio")).toEqual(workspaceColorFor("studio"))
  })
  it("uses a neutral gray for the unassigned sentinel", () => {
    expect(workspaceColorFor(UNASSIGNED_SLUG).css).toBe("#808080")
  })

  it("an override takes precedence over the hash default", () => {
    const hashDefault = workspaceColorFor("studio")
    const overrideIndex = (hashDefault.index + 1) % WORKSPACE_PALETTE.length
    const overridden = workspaceColorFor("studio", { studio: overrideIndex })
    expect(overridden.index).toBe(overrideIndex)
    expect(overridden.css).toBe(WORKSPACE_PALETTE[overrideIndex])
    expect(overridden.css).not.toBe(hashDefault.css)
  })

  it("an override for the neutral unassigned index resolves to the neutral gray", () => {
    expect(workspaceColorFor("studio", { studio: UNASSIGNED_COLOR_INDEX })).toEqual({
      index: UNASSIGNED_COLOR_INDEX,
      css: "#808080",
    })
  })

  it("an override only applies to its own slug — other slugs keep their hash default", () => {
    const studioDefault = workspaceColorFor("studio")
    expect(workspaceColorFor("studio", { other: 3 })).toEqual(studioDefault)
  })

  it("no override present (or reset — key absent) falls back to the hash default, unchanged", () => {
    expect(workspaceColorFor("studio", {})).toEqual(workspaceColorFor("studio"))
    expect(workspaceColorFor("studio", undefined)).toEqual(workspaceColorFor("studio"))
  })

  it("ignores an out-of-range or non-integer override and falls back to the hash default", () => {
    const hashDefault = workspaceColorFor("studio")
    expect(workspaceColorFor("studio", { studio: -1 })).toEqual(hashDefault)
    expect(workspaceColorFor("studio", { studio: UNASSIGNED_COLOR_INDEX + 1 })).toEqual(hashDefault)
    expect(workspaceColorFor("studio", { studio: 1.5 })).toEqual(hashDefault)
  })
})

describe("WORKSPACE_PALETTE accessibility", () => {
  it("every accent color has a readable relative luminance", () => {
    for (const color of WORKSPACE_PALETTE) {
      const lum = relativeLuminance(color)
      expect(lum, color).toBeGreaterThanOrEqual(0.18)
      expect(lum, color).toBeLessThanOrEqual(0.75)
    }
  })
})

// ─── Design B: lane classification ──────────────────────────────────────────
describe("laneOf / autoGroupOf", () => {
  it("routes human-origin sessions to the agents lane", () => {
    expect(laneOf(session())).toBe("agents")
    expect(laneOf(session({ origin: "vscode" }))).toBe("agents")
    expect(autoGroupOf(session())).toBeUndefined()
  })
  it("routes gate/cron/child sessions to the auto lane, sub-grouped", () => {
    expect(autoGroupOf(session({ origin: "gate" }))).toBe("gate")
    expect(autoGroupOf(session({ origin: "cron" }))).toBe("cron")
    expect(laneOf(session({ origin: "gate" }))).toBe("auto")
    expect(laneOf(session({ origin: "cron" }))).toBe("auto")
    expect(laneOf(session({ parentSessionId: "parent" }))).toBe("auto")
    expect(autoGroupOf(session({ parentSessionId: "parent" }))).toBe("task")
  })
  it("no longer routes command sessions into the auto lane (they moved to the Activity panel)", () => {
    expect(autoGroupOf(session({ kind: "command" }))).toBeUndefined()
    expect(laneOf(session({ kind: "command" }))).toBe("agents")
  })
  it("prefers gate over cron over task when tells overlap", () => {
    expect(autoGroupOf(session({ origin: "gate", kind: "command" }))).toBe("gate")
    expect(autoGroupOf(session({ origin: "cron", kind: "command" }))).toBe("cron")
    expect(autoGroupOf(session({ origin: "gate", parentSessionId: "p" }))).toBe("gate")
  })
  it("follows the lineage root when the pool is given (#996 attached children)", () => {
    const pool = (...sessions: SessionSummary[]) => new Map(sessions.map(s => [s.id, s]))
    const human = session({ id: "human" })
    const cron = session({ id: "cron", origin: "cron" })
    const child = session({ id: "child", parentSessionId: "human" })
    const grandchild = session({ id: "grandchild", parentSessionId: "child" })
    const cronChild = session({ id: "cron-child", parentSessionId: "cron" })
    // Children of a human chat root stay in the agents lane, any depth down.
    expect(autoGroupOf(child, pool(human, child))).toBeUndefined()
    expect(laneOf(child, pool(human, child))).toBe("agents")
    expect(laneOf(grandchild, pool(human, child, grandchild))).toBe("agents")
    // Children of a machine root, or orphans whose parent isn't loaded, are Tasks.
    expect(autoGroupOf(cronChild, pool(cron, cronChild))).toBe("task")
    expect(autoGroupOf(child, pool(child))).toBe("task")
    // A parentSessionId cycle can't loop — it reads as no human root.
    const a = session({ id: "a", parentSessionId: "b" })
    const b = session({ id: "b", parentSessionId: "a" })
    expect(autoGroupOf(a, pool(a, b))).toBe("task")
  })
})

// ─── Design B: attention sections ───────────────────────────────────────────
describe("sectionFor", () => {
  it("folds each activity into its fixed-priority section", () => {
    expect(
      sectionFor(session({ awaitingInput: true, awaitingQuestion: { text: "q?", source: "heuristic" } })),
    ).toBe("needs-you")
    // No question — parked with nothing to answer → the quiet section.
    expect(sectionFor(session({ awaitingInput: true }))).toBe("quiet")
    expect(sectionFor(session({ busy: true }))).toBe("running")
    expect(sectionFor(session({ busy: true, lastActivityAt: "2026-01-01T23:00:00Z" }), NOW)).toBe("attention")
    expect(sectionFor(session({ status: "error" }))).toBe("failed")
    expect(sectionFor(session({ busy: false }))).toBe("quiet")
    expect(sectionFor(session({ status: "exited" }))).toBe("earlier")
    expect(sectionFor(session({ status: "killed", killedMidTurn: true }))).toBe("earlier")
  })

  it("folds a session parked with background tasks into the same 'quiet' section as other idle sessions", () => {
    expect(sectionFor(session({ busy: false, pendingBgTasks: 2 }))).toBe("quiet")
  })
})

describe("buildSessionsWebviewModel — attention sections", () => {
  it("organizes the agents lane into the six sections in fixed order", () => {
    const sessions = [
      session({ id: "await", cwd: "/Code/studio", awaitingInput: true, awaitingQuestion: { text: "q?", source: "heuristic" } }),
      session({ id: "bg", cwd: "/Code/studio", busy: false, pendingBgTasks: 1 }),
      session({ id: "run", cwd: "/Code/studio", busy: true }),
      session({ id: "fail", cwd: "/Code/studio", status: "error" }),
      session({ id: "stall", cwd: "/Code/studio", busy: true, lastActivityAt: "2026-01-01T23:00:00Z" }),
      session({ id: "idle", cwd: "/Code/studio", busy: false }),
      session({ id: "done", cwd: "/Code/studio", status: "exited" }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups.map(g => g.key)).toEqual(["needs-you", "running", "attention", "failed", "quiet", "earlier"])
    expect(model.groups.map(g => g.label)).toEqual(["Needs you", "Running", "Attention", "Failed", "Quiet", "Earlier"])
    // The awaiting-bg session lands in the same Quiet list as the plain idle
    // session — no dedicated section of its own.
    expect(model.groups.find(g => g.key === "quiet")?.rows.map(r => r.id).sort()).toEqual(["bg", "idle"])
    expect(model.groups.find(g => g.key === "earlier")?.hint).toBe("last 24 h")
    expect(model.groups.find(g => g.key === "failed")?.rows.map(r => r.id)).toEqual(["fail"])
    expect(model.groups.find(g => g.key === "attention")?.rows.map(r => r.id)).toEqual(["stall"])
    expect(model.shownCount).toBe(7)
  })

  it("omits empty sections", () => {
    const model = buildSessionsWebviewModel(
      [session({ cwd: "/Code/studio", awaitingInput: true, awaitingQuestion: { text: "q?", source: "heuristic" } })],
      studioConfig,
      opts(),
    )
    expect(model.groups.map(g => g.key)).toEqual(["needs-you"])
  })

  it("a starting session with no activity preview shows 'booting…', never a fabricated message", () => {
    const model = buildSessionsWebviewModel([session({ cwd: "/Code/studio", status: "starting" })], studioConfig, opts())
    const row = model.groups[0]!.rows[0]! as WebviewRow
    expect(row.status).toBe("starting")
    expect(row.message).toBe("booting…")
  })

    it("an awaiting question becomes the row's message — the why-it-waits answer", () => {
    const rowOf = (over: Partial<SessionSummary>): WebviewRow => {
      const model = buildSessionsWebviewModel([session({ cwd: "/Code/studio", ...over })], studioConfig, opts())
      return model.groups.filter(g => g.key === "quiet" || g.key === "needs-you").flatMap(g => g.rows)[0]!
    }
    const q = rowOf({
      awaitingInput: true,
      awaitingQuestion: {
        text: "Context is at 69%. Continue fresh to avoid losing continuity?",
        options: ["continue-fresh", "keep-going"],
        source: "structured",
      },
    })
    expect(q.message).toBe("Context is at 69%. Continue fresh to avoid losing continuity?")
    // The no-question parked phrase, replacing an alarming read on the row.
    const parked = rowOf({ awaitingInput: true }) as WebviewRow
    expect(parked.message).toBe("idle, waiting for next prompt")
    // A blank question text is no question: same parked phrase, never "".
    const blank = rowOf({ awaitingInput: true, awaitingQuestion: { text: "  ", source: "heuristic" } }) as WebviewRow
    expect(blank.message).toBe("idle, waiting for next prompt")
  })

  it("an ended session with an outcome shows its outcome hint instead of its last activity line", () => {
    const rowOf = (over: Partial<SessionSummary>): WebviewRow => {
      const model = buildSessionsWebviewModel([session({ cwd: "/Code/studio", ...over })], studioConfig, opts())
      return model.groups[0]!.rows[0]! as WebviewRow
    }
    const activitySummary = { text: "Running the gate", state: "terminé", at: "2026-01-01T23:00:00Z" }
    const produced = rowOf({ status: "killed", activitySummary, outcome: { status: "produced", summary: "Opened PR #12." } })
    expect([produced.message, produced.messageMuted]).toEqual(["Opened PR #12.", false])
    const empty = rowOf({ status: "exited", activitySummary, outcome: { status: "empty" } })
    expect([empty.message, empty.messageMuted]).toEqual(["no output", true])
    // No outcome (older than the feature) ⇒ the row is unchanged.
    const legacy = rowOf({ status: "exited", activitySummary })
    expect([legacy.message, legacy.messageMuted]).toEqual(["Running the gate", false])
  })

  it("splits stalled (Attention) from failed (Failed)", () => {
    const sessions = [
      session({ id: "stalled", cwd: "/Code/studio", busy: true, lastActivityAt: "2026-01-01T23:00:00Z" }),
      session({ id: "failed", cwd: "/Code/studio", status: "error" }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups.find(g => g.key === "attention")?.rows.map(r => r.id)).toEqual(["stalled"])
    expect(model.groups.find(g => g.key === "failed")?.rows.map(r => r.id)).toEqual(["failed"])
  })

  it("a failed row shows its cause, error-styled, with the full lastError as tooltip", () => {
    const lastError = "agent_start: spawn failed \u2014 [unknown_mode at config.mode] Mode 'background' is not declared"
    const model = buildSessionsWebviewModel(
      [session({ cwd: "/Code/studio", status: "error", lastError, outcome: { status: "empty" } })],
      studioConfig,
      opts(),
    )
    const row = model.groups[0]!.rows[0]! as WebviewRow
    expect([row.message, row.messageMuted, row.messageError, row.messageTitle]).toEqual([
      "spawn failed \u00b7 unknown mode 'background'",
      false,
      true,
      lastError,
    ])
  })

  it("maps a row's fields from the reused pure helpers", () => {
    const sessions = [
      session({
        id: "a",
        cwd: "/Code/studio",
        adapterSlug: "hermes",
        model: "glm-5.2",
        costUsd: 0.42,
        contextUsed: 33,
        contextSize: 100,
        label: "exec · canvakit-extract",
        busy: true,
      }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    const row = model.groups[0]!.rows[0]! as WebviewRow
    expect(row.name).toBe("exec · canvakit-extract")
    expect(row.logo).toEqual({ kind: "icon", file: "hermes.svg" })
    expect(row.model).toBe("glm-5.2")
    expect(row.cost).toBe("$0.42")
    expect(row.ctxPercent).toBe(33)
    // In-place is the unremarkable default — the tag shows WHERE it runs
    // (the workspace label), with the posture + path relegated to the hover.
    expect(row.tag).toBe("Demo App")
    expect(row.tagTitle).toBe("/Code/studio · runs in-place")
    expect(row.workspace?.slug).toBe("studio")
  })

  it("renders no location tag for an in-place session with no resolvable workspace", () => {
    const sessions = [session({ id: "a", cwd: "/somewhere/else", workspaceSlug: "default" })]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    const row = model.groups[0]!.rows[0]! as WebviewRow
    expect(row.tag).toBe("")
    expect(row.tagTitle).toBe("/somewhere/else · runs in-place")
  })

  it("keeps the worktree glyph tag for an isolated session, path in the hover", () => {
    const sessions = [
      session({ id: "a", cwd: "/Code/studio", worktreePath: "/Code/studio/.worktrees/fix-auth" }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    const row = model.groups[0]!.rows[0]! as WebviewRow
    expect(row.tag).toContain("fix-auth")
    expect(row.tagTitle).toBe("/Code/studio · isolated worktree")
  })

  it("falls back to session.kind for the logo when adapterSlug is absent", () => {
    const sessions = [session({ id: "a", cwd: "/Code/studio", kind: "browser" })]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    const row = model.groups[0]!.rows[0]! as WebviewRow
    expect(row.logo).toEqual({ kind: "icon", file: "browser.svg" })
  })

  it("carries pendingBgTasks onto the row for the pulsing bg-tasks dot", () => {
    const sessions = [
      session({ id: "a", cwd: "/Code/studio", busy: false, pendingBgTasks: 3 }),
      session({ id: "b", cwd: "/Code/studio", busy: false }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    const rows = model.groups.flatMap(g => g.rows)
    const a = rows.find(r => r.id === "a")!
    const b = rows.find(r => r.id === "b")!
    expect(a.pendingBgTasks).toBe(3)
    // The row status still reflects bg-unwatched (dot color) even though both
    // rows now share the same Quiet section.
    expect(a.status).toBe("bg-unwatched")
    // Absent field → 0 (older daemon tolerated), so no dot renders.
    expect(b.pendingBgTasks).toBe(0)
  })

  it("marks a locally-watched row for the plain-👁 chip (same glyph as the tree)", () => {
    const sessions = [session({ id: "a", cwd: "/Code/studio" }), session({ id: "b", cwd: "/Code/studio" })]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts({ watchedIds: new Set(["a"]) }))
    const rows = model.groups.flatMap(g => g.rows)
    expect(rows.find(r => r.id === "a")!.locallyWatched).toBe(true)
    expect(rows.find(r => r.id === "b")!.locallyWatched).toBe(false)
    // No watchedIds (service unwired) → nobody is locally watched.
    const bare = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(bare.groups.flatMap(g => g.rows).every(r => !r.locallyWatched)).toBe(true)
  })
})

describe("buildSessionsWebviewModel — pinned group", () => {
  it("lifts a pinned session into its own group at the very top, ahead of Needs you", () => {
    const sessions = [
      session({ id: "await", cwd: "/Code/studio", awaitingInput: true, awaitingQuestion: { text: "q?", source: "heuristic" } }),
      session({ id: "pinned-idle", cwd: "/Code/studio", busy: false, pinned: true }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups.map(g => g.key)).toEqual(["pinned", "needs-you"])
    expect(model.groups[0]!.label).toBe("Pinned")
    expect(model.groups[0]!.rows.map(r => r.id)).toEqual(["pinned-idle"])
  })

  it("removes a pinned row from its normal attention section — never rendered twice", () => {
    const sessions = [session({ id: "a", cwd: "/Code/studio", awaitingInput: true, pinned: true })]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups.map(g => g.key)).toEqual(["pinned"])
    expect(model.groups.find(g => g.key === "needs-you")).toBeUndefined()
    expect(model.shownCount).toBe(1)
  })

  it("marks the row itself pinned:true", () => {
    const sessions = [session({ id: "a", cwd: "/Code/studio", pinned: true })]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups[0]!.rows[0]!.pinned).toBe(true)
  })

  it("omits the Pinned group entirely when nothing is pinned", () => {
    const sessions = [session({ id: "a", cwd: "/Code/studio", busy: true })]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups.some(g => g.key === "pinned")).toBe(false)
  })

  it("also lifts a pinned session in the auto lane, ahead of its subgroup", () => {
    const sessions = [
      session({ id: "gate", cwd: "/Code/studio", origin: "gate", status: "exited" }),
      session({ id: "cron-pinned", cwd: "/Code/studio", origin: "cron", label: "cron:cron_abc", status: "exited", pinned: true }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts({ lane: "auto" }))
    expect(model.groups.map(g => g.key)).toEqual(["pinned", "gate"])
    expect(model.groups[0]!.rows.map(r => r.id)).toEqual(["cron-pinned"])
  })

  it("keeps pinned rows' incoming recency order among themselves", () => {
    const sessions = [
      session({ id: "newer", cwd: "/Code/studio", pinned: true, lastActivityAt: "2026-01-02T00:00:00Z" }),
      session({ id: "older", cwd: "/Code/studio", pinned: true, lastActivityAt: "2026-01-01T00:00:00Z" }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups[0]!.rows.map(r => r.id)).toEqual(["newer", "older"])
  })
})

// ─── Design B: Agents | Auto split ──────────────────────────────────────────
describe("buildSessionsWebviewModel — lane split", () => {
  const mixed = [
    session({ id: "human", cwd: "/Code/studio", busy: true }),
    session({ id: "gate", cwd: "/Code/studio", origin: "gate", status: "exited" }),
    session({ id: "cron", cwd: "/Code/studio", origin: "cron", label: "cron:cron_abc12345", status: "exited" }),
    session({ id: "cmd", cwd: "/Code/studio", kind: "command", status: "exited" }),
    session({ id: "child", cwd: "/Code/studio", busy: true, parentSessionId: "human" }),
    session({ id: "orphan", cwd: "/Code/studio", busy: true, parentSessionId: "not-loaded" }),
  ]

  it("counts both lanes regardless of the selected lane", () => {
    const model = buildSessionsWebviewModel(mixed, studioConfig, opts({ lane: "agents" }))
    expect(model.laneCounts).toEqual({ agents: 2, auto: 3 })
  })

  it("keeps a chat session's attached child in the agents lane, nested under it", () => {
    const model = buildSessionsWebviewModel(mixed, studioConfig, opts({ lane: "agents" }))
    const ids = model.groups.flatMap(g => g.rows.map(r => r.id))
    expect(ids).toEqual(["human", "child"])
    const child = model.groups.flatMap(g => g.rows).find(r => r.id === "child")!
    expect(child.depth).toBe(1)
  })

  it("groups the auto lane into Gate reviews / Crons / Tasks, in order, and stops carrying command rows", () => {
    const model = buildSessionsWebviewModel(mixed, studioConfig, opts({ lane: "auto" }))
    expect(model.groups.map(g => g.key)).toEqual(["gate", "cron", "task"])
    expect(model.groups.map(g => g.label)).toEqual(["Gate reviews", "Crons", "Tasks"])
    expect(model.groups.find(g => g.key === "task")!.rows.map(r => r.id)).toEqual(["orphan"])
    expect(model.groups.find(g => (g.key as string) === "command")).toBeUndefined()
  })

  it("filters shell sessions (terminal / command) out of every group", () => {
    const model = buildSessionsWebviewModel(
      [
        session({ id: "term", cwd: "/Code/studio", kind: "terminal", status: "running" }),
        session({ id: "cmd", cwd: "/Code/studio", kind: "command", status: "exited" }),
        session({ id: "human", cwd: "/Code/studio", busy: true }),
      ],
      studioConfig,
      opts({ lane: "agents" }),
    )
    const ids = model.groups.flatMap(g => g.rows.map(r => r.id))
    expect(ids).toEqual(["human"])
    expect(model.shownCount).toBe(1)
  })

  it("keeps a child whose shell parent was filtered out in the Auto lane's Tasks group", () => {
    const model = buildSessionsWebviewModel(
      [
        session({ id: "cmd", cwd: "/Code/studio", kind: "command", status: "running" }),
        session({ id: "child", cwd: "/Code/studio", busy: true, parentSessionId: "cmd" }),
      ],
      studioConfig,
      opts({ lane: "auto" }),
    )
    expect(model.groups.map(g => g.key)).toEqual(["task"])
    expect(model.groups[0]!.rows.map(r => r.id)).toEqual(["child"])
  })

  it("cleans up the machine-session name (cron · shortId, gate-review)", () => {
    const model = buildSessionsWebviewModel(mixed, studioConfig, opts({ lane: "auto" }))
    const cron = model.groups.find(g => g.key === "cron")!.rows[0]!
    expect(cron.name).toBe("cron")
    expect(cron.idMono).toBe("abc12345")
    const gate = model.groups.find(g => g.key === "gate")!.rows[0]!
    expect(gate.name).toBe("gate-review")
  })
})

// ─── Design B: cron collapsing ──────────────────────────────────────────────
describe("cronJobIdOf / collapseCronRuns", () => {
  it("extracts a cron job id from the cron:<jobId> label", () => {
    expect(cronJobIdOf({ label: "cron:cron_d8ee2e36-abcd" })).toBe("cron_d8ee2e36-abcd")
    expect(cronJobIdOf({ label: "exec · foo" })).toBeUndefined()
    expect(cronJobIdOf({ label: undefined })).toBeUndefined()
  })

  it("collapses consecutive same-job cron runs into one row with a run count", () => {
    const cronRow = (id: string, jobId: string): WebviewRow =>
      ({ id, session: session({ id, label: `cron:${jobId}` }), runs: undefined }) as unknown as WebviewRow
    const rows = [
      cronRow("r3", "cron_a"),
      cronRow("r2", "cron_a"),
      cronRow("r1", "cron_a"),
      cronRow("q1", "cron_b"),
    ]
    const collapsed = collapseCronRuns(rows)
    expect(collapsed.map(r => r.id)).toEqual(["r3", "q1"])
    expect(collapsed[0]!.runs).toBe(3)
    expect(collapsed[1]!.runs).toBeUndefined()
  })

  it("collapses cron runs end-to-end in the auto lane", () => {
    const cronRun = (id: string, at: string) =>
      session({ id, cwd: "/Code/studio", origin: "cron", label: "cron:cron_d8ee2e36", status: "exited", lastActivityAt: at })
    const sessions = [
      cronRun("run-3", "2026-01-01T23:30:00Z"),
      cronRun("run-2", "2026-01-01T23:20:00Z"),
      cronRun("run-1", "2026-01-01T23:10:00Z"),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts({ lane: "auto" }))
    const crons = model.groups.find(g => g.key === "cron")!
    expect(crons.rows).toHaveLength(1)
    expect(crons.rows[0]!.runs).toBe(3)
    expect(crons.rows[0]!.idMono).toBe("d8ee2e36")
    expect(model.shownCount).toBe(1)
  })
})

describe("buildSessionsWebviewModel — colorOverrides", () => {
  it("an override reflects in both the rail chip and the row's workspace colorIndex", () => {
    const sessions = [session({ id: "a", cwd: "/Code/studio", busy: true })]
    const hashDefault = workspaceColorFor("studio")
    const overrideIndex = (hashDefault.index + 1) % WORKSPACE_PALETTE.length
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts({ colorOverrides: { studio: overrideIndex } }))
    const railEntry = model.rail.find(r => r.slug === "studio")
    expect(railEntry?.colorIndex).toBe(overrideIndex)
    expect(railEntry?.css).toBe(WORKSPACE_PALETTE[overrideIndex])
    const row = model.groups.flatMap(g => g.rows).find(r => r.id === "a")
    expect(row?.workspace?.colorIndex).toBe(overrideIndex)
  })

  it("with no colorOverrides, rail/row colors are unchanged from the hash default", () => {
    const sessions = [session({ id: "a", cwd: "/Code/studio", busy: true })]
    const withOverrides = buildSessionsWebviewModel(sessions, studioConfig, opts({ colorOverrides: {} }))
    const withoutOverrides = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(withOverrides.rail.find(r => r.slug === "studio")?.colorIndex).toBe(
      withoutOverrides.rail.find(r => r.slug === "studio")?.colorIndex,
    )
  })
})

describe("gateApproved", () => {
  it("flags an approving gate session and nothing else", () => {
    expect(gateApproved(session({ origin: "gate", activitySummary: { text: "Verdict: approved", state: "done", at: "" } }))).toBe(true)
    expect(gateApproved(session({ origin: "gate", activitySummary: { text: "Verdict: changes requested", state: "done", at: "" } }))).toBe(false)
    expect(gateApproved(session({ activitySummary: { text: "approved" } as never }))).toBe(false)
  })
})

describe("stallTooltipFor", () => {
  it("is undefined when the session isn't flagged by the daemon's turn-liveness watchdog", () => {
    expect(stallTooltipFor(session(), NOW)).toBeUndefined()
  })

  it("reports the silent duration since the daemon-stamped stalledSinceMs, not any client-side guess", () => {
    const stalledSinceMs = NOW - 6 * 60_000
    expect(stallTooltipFor(session({ stalledSinceMs }), NOW)).toBe(
      "no adapter activity for 6min mid-turn — stream may be dead",
    )
  })

  it("clamps to non-negative when stalledSinceMs is somehow after now", () => {
    expect(stallTooltipFor(session({ stalledSinceMs: NOW + 60_000 }), NOW)).toBe(
      "no adapter activity for 0s mid-turn — stream may be dead",
    )
  })
})

describe("toRow (via buildSessionsWebviewModel) — stall badge", () => {
  it("carries stallTooltip through onto the rendered row only when stalledSinceMs is set", () => {
    const flagged = session({ id: "flagged", busy: true, stalledSinceMs: NOW - 6 * 60_000 })
    const healthy = session({ id: "healthy", busy: true })
    const model = buildSessionsWebviewModel(
      [flagged, healthy],
      { version: 1, workspaces: [] },
      opts(),
    )
    const rows = model.groups.flatMap(g => g.rows)
    const flaggedRow = rows.find(r => r.id === "flagged")
    const healthyRow = rows.find(r => r.id === "healthy")
    expect(flaggedRow?.stallTooltip).toBe("no adapter activity for 6min mid-turn — stream may be dead")
    expect(healthyRow?.stallTooltip).toBeUndefined()
  })
})

// ─── Design B: project rail ─────────────────────────────────────────────────
describe("buildSessionsWebviewModel — project rail", () => {
  it("builds an All chip plus one chip per workspace with counts", () => {
    const sessions = [
      session({ id: "a", cwd: "/Code/studio", busy: true }),
      session({ id: "b", cwd: "/Code/other", busy: true }),
      session({ id: "c", cwd: "/Code/other", busy: true }),
    ]
    const model = buildSessionsWebviewModel(sessions, multiConfig, opts())
    expect(model.rail[0]).toMatchObject({ slug: null, label: "All", count: 3 })
    const studio = model.rail.find(r => r.slug === "studio")
    const other = model.rail.find(r => r.slug === "other")
    expect(studio?.count).toBe(1)
    expect(other?.count).toBe(2)
  })

  it("lights the ochre awaiting dot only on projects holding an awaiting session", () => {
    const sessions = [
      session({ id: "a", cwd: "/Code/studio", awaitingInput: true, awaitingQuestion: { text: "q?", source: "heuristic" } }),
      session({ id: "b", cwd: "/Code/other", busy: true }),
    ]
    const model = buildSessionsWebviewModel(sessions, multiConfig, opts())
    expect(model.rail.find(r => r.slug === null)?.awaiting).toBe(true)
    expect(model.rail.find(r => r.slug === "studio")?.awaiting).toBe(true)
    expect(model.rail.find(r => r.slug === "other")?.awaiting).toBe(false)
  })

  it("scopes the rail to the current lane", () => {
    const sessions = [
      session({ id: "human", cwd: "/Code/studio", busy: true }),
      session({ id: "gate", cwd: "/Code/other", origin: "gate", status: "exited" }),
    ]
    const agents = buildSessionsWebviewModel(sessions, multiConfig, opts({ lane: "agents" }))
    expect(agents.rail.map(r => r.slug)).toEqual([null, "studio"])
    const auto = buildSessionsWebviewModel(sessions, multiConfig, opts({ lane: "auto" }))
    expect(auto.rail.map(r => r.slug)).toEqual([null, "other"])
  })

  it("filters the list to the selected project", () => {
    const sessions = [
      session({ id: "a", cwd: "/Code/studio", busy: true }),
      session({ id: "b", cwd: "/Code/other", busy: true }),
    ]
    const model = buildSessionsWebviewModel(sessions, multiConfig, opts({ project: "studio" }))
    expect(model.groups.flatMap(g => g.rows.map(r => r.id))).toEqual(["a"])
  })
})

describe("buildSessionsWebviewModel — filtering + totals", () => {
  it("hides archived sessions entirely by default", () => {
    const sessions = [
      session({ id: "live", cwd: "/Code/studio", busy: true }),
      session({ id: "arch", cwd: "/Code/studio", status: "exited", archived: true }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups.flatMap(g => g.rows.map(r => r.id))).toEqual(["live"])
  })

  it("toggle ON shows ONLY archived rows — active sessions are excluded, not merged in", () => {
    const sessions = [
      session({ id: "live", cwd: "/Code/studio", busy: true }),
      session({ id: "arch", cwd: "/Code/studio", status: "exited", archived: true }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts({ includeArchived: true }))
    const rows = model.groups.flatMap(g => g.rows)
    expect(rows.map(r => r.id)).toEqual(["arch"])
    expect(rows[0]?.archived).toBe(true)
  })

  it("toggle OFF shows ONLY active rows — archived sessions are excluded", () => {
    const sessions = [
      session({ id: "live", cwd: "/Code/studio", busy: true }),
      session({ id: "arch", cwd: "/Code/studio", status: "exited", archived: true }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts({ includeArchived: false }))
    const rows = model.groups.flatMap(g => g.rows)
    expect(rows.map(r => r.id)).toEqual(["live"])
  })

  it("an empty archived set renders no rows in the archived-only view", () => {
    const sessions = [session({ id: "live", cwd: "/Code/studio", busy: true })]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts({ includeArchived: true }))
    expect(model.groups.flatMap(g => g.rows)).toEqual([])
    expect(model.shownCount).toBe(0)
  })

  it("a live continuation of an archived predecessor doesn't leak into the wrong view", () => {
    const sessions = [
      session({ id: "old", cwd: "/Code/studio", status: "exited", archived: true }),
      session({ id: "new", cwd: "/Code/studio", busy: true, continuedFrom: "old" }),
    ]
    const archivedOnly = buildSessionsWebviewModel(sessions, studioConfig, opts({ includeArchived: true }))
    expect(archivedOnly.groups.flatMap(g => g.rows.map(r => r.id))).toEqual(["old"])

    const activeOnly = buildSessionsWebviewModel(sessions, studioConfig, opts({ includeArchived: false }))
    expect(activeOnly.groups.flatMap(g => g.rows.map(r => r.id))).toEqual(["new"])
  })

  it("honors an explicit loadedCount for the footer (item 2 pinned extras)", () => {
    const sessions = [session({ id: "a", busy: true }), session({ id: "b", busy: true })]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts({ loadedCount: 1, serverTotal: 50 }))
    expect(model.loadedCount).toBe(1)
  })

  it("marks a kept-alive session as watched (item 5)", () => {
    const model = buildSessionsWebviewModel(
      [session({ id: "w", cwd: "/Code/studio", busy: true, keepAlive: true })],
      studioConfig,
      opts(),
    )
    expect(model.groups[0]!.rows[0]!.watched).toBe(true)
  })

  it("nests a subagent under its loaded human spawner in the agents lane (#996)", () => {
    const sessions = [
      session({ id: "parent", cwd: "/Code/studio", busy: true }),
      session({ id: "child", cwd: "/Code/studio", busy: true, parentSessionId: "parent" }),
    ]
    const agentsModel = buildSessionsWebviewModel(sessions, studioConfig, opts())
    const running = agentsModel.groups.find(g => g.key === "running")!
    expect(running.rows.map(r => r.id)).toEqual(["parent", "child"])
    expect(running.rows.map(r => r.depth)).toEqual([0, 1])

    const autoModel = buildSessionsWebviewModel(sessions, studioConfig, opts({ lane: "auto" }))
    expect(autoModel.groups.find(g => g.key === "task")).toBeUndefined()
  })

  it("routes a subagent whose parent isn't loaded to the auto lane's Tasks group", () => {
    const sessions = [session({ id: "child", cwd: "/Code/studio", busy: true, parentSessionId: "gone" })]
    const autoModel = buildSessionsWebviewModel(sessions, studioConfig, opts({ lane: "auto" }))
    const tasks = autoModel.groups.find(g => g.key === "task")!
    expect(tasks.rows[0]!.id).toBe("child")
  })

  it("filters by the pinned search input via the reused predicate", () => {
    const sessions = [
      session({ id: "a", cwd: "/Code/studio", label: "sales-analysis", busy: true }),
      session({ id: "b", cwd: "/Code/studio", label: "unrelated", busy: true }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts({ search: "sales" }))
    expect(model.shownCount).toBe(1)
    expect(model.groups[0]!.rows[0]!.id).toBe("a")
  })

  it("tracks loaded and server totals independently of shown rows", () => {
    const sessions = [session({ id: "a", label: "apple", busy: true }), session({ id: "b", label: "banana", busy: true })]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts({ serverTotal: 283 }))
    expect(model.loadedCount).toBe(2)
    expect(model.serverTotal).toBe(283)
  })
})

// ─── Mission view (focus mode) ──────────────────────────────────────────────
describe("focusTreeRows", () => {
  const row = (id: string, status: WebviewRowStatus, parentSessionId?: string): WebviewRow =>
    ({ id, depth: 0, status, name: id, session: session({ id, status: "running", parentSessionId }) }) as unknown as WebviewRow

  it("keeps an exited child in its parent's tree — every status included", () => {
    const rows = [row("root", "idle"), row("live-child", "working", "root"), row("dead-child", "done", "root")]
    const tree = focusTreeRows(rows, "root")
    expect(tree.map(r => r.id)).toEqual(["root", "live-child", "dead-child"])
    expect(tree.map(r => r.depth)).toEqual([0, 1, 1])
  })

  it("nests a grandchild under its parent, depth-first", () => {
    const rows = [row("root", "idle"), row("child", "idle", "root"), row("grandchild", "failed", "child")]
    const tree = focusTreeRows(rows, "root")
    expect(tree.map(r => [r.id, r.depth])).toEqual([
      ["root", 0],
      ["child", 1],
      ["grandchild", 2],
    ])
  })

  it("never leaks an unrelated root into the tree", () => {
    const rows = [row("root", "idle"), row("other", "working"), row("other-child", "idle", "other")]
    expect(focusTreeRows(rows, "root").map(r => r.id)).toEqual(["root"])
  })

  it("yields an empty list for an unknown rootId, not a throw", () => {
    expect(focusTreeRows([row("root", "idle")], "nope")).toEqual([])
    expect(focusTreeRows([], "nope")).toEqual([])
  })

  it("focuses a mid-tree row and a lineage cycle can't loop the walk", () => {
    const rows = [row("root", "idle"), row("mid", "idle", "root"), row("leaf", "done", "mid")]
    expect(focusTreeRows(rows, "mid").map(r => r.id)).toEqual(["mid", "leaf"])
    const a = row("a", "idle", "b")
    const b = row("b", "idle", "a")
    expect(focusTreeRows([a, b], "a").map(r => r.id)).toEqual(["a", "b"])
  })
})

describe("missionSummaryFor / missionCountsText", () => {
  const row = (id: string, status: WebviewRowStatus, name = id): WebviewRow =>
    ({ id, depth: 0, status, name, session: session({ id }) }) as unknown as WebviewRow

  it("carries the root's id + label, the total, and the per-status breakdown", () => {
    const tree = [
      row("root", "idle", "supervisor"),
      row("a", "working"),
      row("b", "working"),
      row("c", "done"),
      row("d", "done"),
      row("e", "done"),
      row("f", "done"),
      row("g", "failed"),
    ]
    expect(missionSummaryFor(tree)).toEqual({
      rootId: "root",
      rootLabel: "supervisor",
      total: 8,
      byStatus: {
        working: 2,
        starting: 0,
        delegating: 0,
        awaiting: 0,
        "idle-awaiting": 0,
        "bg-unwatched": 0,
        "waiting-passive": 0,
        "errored-turn": 0,
        parked: 0,
        idle: 1,
        stalled: 0,
        failed: 1,
        stopped: 0,
        done: 4,
      },
    })
    expect(missionCountsText(missionSummaryFor(tree)!)).toBe("8 sessions · 2 running · 1 idle · 4 done · 1 failed")
  })

  it("is undefined for an empty tree and handles the singular", () => {
    expect(missionSummaryFor([])).toBeUndefined()
    expect(missionCountsText({ rootId: "r", rootLabel: "x", total: 1, byStatus: { working: 1, starting: 0, delegating: 0, "waiting-passive": 0, awaiting: 0, "idle-awaiting": 0, "bg-unwatched": 0, parked: 0, idle: 0, stalled: 0, "errored-turn": 0, failed: 0, stopped: 0, done: 0 } })).toBe(
      "1 session · 1 running",
    )
  })
})

describe("buildFocusViewModel / focusable", () => {
  it("renders the whole tree regardless of the section each status buckets into", () => {
    const sessions = [
      session({ id: "sup", cwd: "/Code/studio", busy: false }),
      session({ id: "exec-live", cwd: "/Code/studio", busy: true, parentSessionId: "sup" }),
      session({ id: "exec-done", cwd: "/Code/studio", status: "exited", parentSessionId: "sup" }),
      session({ id: "stranger", cwd: "/Code/studio", busy: true }),
    ]
    const focus = buildFocusViewModel(sessions, studioConfig, opts(), "sup")!
    expect(focus.rows.map(r => r.id)).toEqual(["sup", "exec-live", "exec-done"])
    expect(focus.rows.map(r => r.depth)).toEqual([0, 1, 1])
    expect(focus.summary.rootId).toBe("sup")
    // An older daemon omits childrenBusy: it is derived from the loaded lineage, so
    // the supervisor reads as delegating to its one busy child.
    expect(focus.countsText).toBe("3 sessions · 1 running · 1 delegating · 1 done")
    // An unknown root yields undefined, not a throw.
    expect(buildFocusViewModel(sessions, studioConfig, opts(), "nope")).toBeUndefined()
  })

  it("marks a root with even an EXITED child focusable, in the sectioned model", () => {
    const sessions = [
      session({ id: "sup", cwd: "/Code/studio", busy: false }),
      session({ id: "exec-done", cwd: "/Code/studio", status: "exited", parentSessionId: "sup" }),
      session({ id: "lone", cwd: "/Code/studio", busy: true }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    const rows = model.groups.flatMap(g => g.rows)
    // The exited child lands in Earlier, flat — but the supervisor row is
    // still flagged as a focusable mission root.
    expect(rows.find(r => r.id === "sup")!.focusable).toBe(true)
    expect(rows.find(r => r.id === "exec-done")!.focusable).toBe(false)
    expect(rows.find(r => r.id === "lone")!.focusable).toBe(false)
  })
})

describe("summaryTextFor", () => {
  const base = { lane: "agents" as const, rail: [], laneCounts: { agents: 0, auto: 0 }, groups: [], counts: countSessions([]) }
  it("reports loaded-of-server-total when unfiltered", () => {
    expect(summaryTextFor({ ...base, shownCount: 0, loadedCount: 50, serverTotal: 283 }, false)).toBe("50 of 283 loaded")
  })
  it("reports shown-of-loaded when a filter is active", () => {
    expect(summaryTextFor({ ...base, shownCount: 3, loadedCount: 50, serverTotal: 283 }, true)).toBe("3 of 50 shown")
  })
})

describe("buildSessionsWebviewModel — full-store lineage map (opts.lineageById)", () => {
  it("classifies a child into Agents when its parent exists only in the lineage map (parent not paged in yet)", () => {
    const child = session({ id: "child", cwd: "/Code/studio", busy: true, parentSessionId: "off-page-parent" })
    const lineageById = new Map([
      ["off-page-parent", session({ id: "off-page-parent" })],
    ])

    // Without the map: the page-local fallback reads the child as an orphan task.
    const before = buildSessionsWebviewModel([child], studioConfig, opts({ lane: "agents" }))
    expect(before.laneCounts).toEqual({ agents: 0, auto: 1 })

    const after = buildSessionsWebviewModel([child], studioConfig, opts({ lane: "agents", lineageById }))
    expect(after.laneCounts).toEqual({ agents: 1, auto: 0 })
    expect(after.groups.flatMap(g => g.rows.map(r => r.id))).toContain("child")
  })

  it("a DEAD pre-restart human parent in the lineage map still anchors its child in Agents (the restart-chain case)", () => {
    const child = session({ id: "child", cwd: "/Code/studio", busy: true, parentSessionId: "old-parent" })
    const lineageById = new Map([
      ["old-parent", session({ id: "old-parent", status: "killed" })],
    ])
    const model = buildSessionsWebviewModel([child], studioConfig, opts({ lane: "agents", lineageById }))
    expect(model.laneCounts).toEqual({ agents: 1, auto: 0 })
  })

  it("flags a genuinely parentless child as an orphaned Auto task — visible, labelled, not a task the operator started", () => {
    const child = session({ id: "child", cwd: "/Code/studio", busy: true, parentSessionId: "long-gone" })
    const lineageById = new Map([["unrelated", session({ id: "unrelated" })]])
    const model = buildSessionsWebviewModel([child], studioConfig, opts({ lane: "auto", lineageById }))
    const tasks = model.groups.find(g => g.key === "task")!
    expect(tasks.rows.map(r => r.id)).toEqual(["child"])
    expect(tasks.rows[0]!.orphaned).toBe(true)
  })

  it("does NOT flag a machine-lineage task as orphaned when its parent is present", () => {
    const gateParent = session({ id: "gate-root", cwd: "/Code/studio", origin: "gate", status: "exited" })
    const child = session({ id: "child", cwd: "/Code/studio", busy: true, parentSessionId: "gate-root" })
    const model = buildSessionsWebviewModel([gateParent, child], studioConfig, opts({ lane: "auto" }))
    const tasks = model.groups.find(g => g.key === "task")!
    expect(tasks.rows.map(r => r.id)).toEqual(["child"])
    expect(tasks.rows[0]!.orphaned).toBe(false)
  })
})

describe("server-stamped lane (SessionSummary.lane) wins over the page-local walk", () => {
  it("a stamped agents-lane child is never demoted to Auto by a missing page-local parent", () => {
    expect(laneOf(session({ parentSessionId: "missing", lane: "agents" }))).toBe("agents")
    expect(autoGroupOf(session({ parentSessionId: "missing", lane: "agents" }))).toBeUndefined()
  })

  it("a stamped auto-lane child stays a task regardless of the local walk", () => {
    const byId = new Map([["p", session({ id: "p" })]])
    expect(laneOf(session({ parentSessionId: "p", lane: "auto" }), byId)).toBe("auto")
    expect(autoGroupOf(session({ parentSessionId: "p", lane: "auto" }), byId)).toBe("task")
  })

  it("own machine tells still pick the Auto subgroup ahead of the stamp", () => {
    expect(autoGroupOf(session({ origin: "gate", lane: "auto" }))).toBe("gate")
    expect(autoGroupOf(session({ origin: "cron", lane: "auto" }))).toBe("cron")
  })
})

describe("conversation terminals in the Sessions list", () => {
  it("keeps a claude PTY row in the Agents lane, named by its derived title; a bash PTY stays out", () => {
    const model = buildSessionsWebviewModel(
      [
        session({
          id: "conv",
          kind: "terminal",
          pty: true,
          argv: ["claude"],
          adapterSlug: "claude-code",
          title: "Fix the flaky watchdog test",
          renamedByUser: false,
          cwd: "/Code/studio",
          lane: "agents",
        }),
        session({ id: "bashpty", kind: "terminal", pty: true, argv: ["bash"], cwd: "/Code/studio" }),
        session({ id: "human", cwd: "/Code/studio", busy: true }),
      ],
      studioConfig,
      opts({ lane: "agents" }),
    )
    const rows = model.groups.flatMap(g => g.rows)
    expect(rows.map(r => r.id)).toContain("conv")
    expect(rows.map(r => r.id)).not.toContain("bashpty")
    expect(rows.find(r => r.id === "conv")!.name).toBe("Fix the flaky watchdog test")
    expect(model.laneCounts.agents).toBe(2)
  })

  it("classifies by argv alone when no adapterSlug was stamped (fresh ['claude'] launch)", () => {
    const model = buildSessionsWebviewModel(
      [session({ id: "conv2", kind: "terminal", pty: true, argv: ["claude"], cwd: "/Code/studio" })],
      studioConfig,
      opts({ lane: "agents" }),
    )
    expect(model.groups.flatMap(g => g.rows.map(r => r.id))).toContain("conv2")
  })
})

describe("buildSessionsWebviewModel — pinned group order is stable (pinnedOrder)", () => {
  it("sorts the Pinned group by pinnedOrder ascending, not recency", () => {
    const sessions = [
      session({ id: "p3", pinned: true, pinnedOrder: 3, lastActivityAt: "2026-01-01T00:00:00Z" }),
      session({ id: "p1", pinned: true, pinnedOrder: 1, lastActivityAt: "2026-01-01T00:00:00Z" }),
      session({ id: "p2", pinned: true, pinnedOrder: 2, lastActivityAt: "2026-01-01T00:00:00Z" }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups[0]!.rows.map(r => r.id)).toEqual(["p1", "p2", "p3"])
  })

  it("a pinned session receiving a new message does NOT move — activity never reorders the group", () => {
    const base = [
      session({ id: "quiet", pinned: true, pinnedOrder: 1, status: "exited", busy: false, lastActivityAt: "2026-01-01T00:00:00Z" }),
      session({ id: "chatty", pinned: true, pinnedOrder: 2, status: "running", lastActivityAt: "2026-01-01T00:00:00Z" }),
    ]
    const before = buildSessionsWebviewModel(base, studioConfig, opts())
    // `quiet` gets a burst of new activity — a newer lastActivityAt than
    // `chatty` AND a running state — the exact shape that used to reshuffle
    // the group, because it inherited compareSessions' running-first order.
    const after = buildSessionsWebviewModel(
      base.map(s => (s.id === "quiet"
        ? { ...s, status: "running", busy: true, lastActivityAt: "2026-01-03T00:00:00Z" }
        : s)),
      studioConfig,
      opts(),
    )
    expect(after.groups[0]!.rows.map(r => r.id)).toEqual(["quiet", "chatty"])
    expect(after.groups[0]!.rows.map(r => r.id)).toEqual(before.groups[0]!.rows.map(r => r.id))
  })

  it("legacy pins (no pinnedOrder) sink below every ordered pin, oldest startedAt first", () => {
    const sessions = [
      session({ id: "legacy-newer", pinned: true, startedAt: "2026-01-05T00:00:00Z" }),
      session({ id: "ordered", pinned: true, pinnedOrder: 1 }),
      session({ id: "legacy-older", pinned: true, startedAt: "2026-01-01T00:00:00Z" }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups[0]!.rows.map(r => r.id)).toEqual(["ordered", "legacy-older", "legacy-newer"])
  })

  it("a tie on pinnedOrder falls back to startedAt ascending, then id ascending", () => {
    const sessions = [
      session({ id: "b", pinned: true, pinnedOrder: 1, startedAt: "2026-01-02T00:00:00Z" }),
      session({ id: "a", pinned: true, pinnedOrder: 1, startedAt: "2026-01-02T00:00:00Z" }),
      session({ id: "c", pinned: true, pinnedOrder: 1, startedAt: "2026-01-01T00:00:00Z" }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    expect(model.groups[0]!.rows.map(r => r.id)).toEqual(["c", "a", "b"])
  })

  it("non-pinned groups still sort running-first then recency (unchanged)", () => {
    const sessions = [
      session({ id: "older-running", status: "running", busy: true, lastActivityAt: "2026-01-01T12:00:00Z" }),
      session({ id: "newer-running", status: "running", busy: true, lastActivityAt: "2026-01-01T23:00:00Z" }),
      session({ id: "idle", status: "exited", busy: false, lastActivityAt: "2026-01-03T00:00:00Z" }),
    ]
    const model = buildSessionsWebviewModel(sessions, studioConfig, opts())
    // Recency descending within the live section, untouched by the pinned
    // work above. The exited session — the most recent of all three — still
    // sinks to Earlier.
    expect(model.groups.find(g => g.key === "attention")!.rows.map(r => r.id)).toEqual(["newer-running", "older-running"])
    expect(model.groups.find(g => g.key === "earlier")!.rows.map(r => r.id)).toEqual(["idle"])
  })
})

describe("comparePinned", () => {
  const subject = (id: string, pinnedOrder: number | undefined, startedAt = "2026-01-01T00:00:00Z"): PinnedOrderSubject =>
    ({ pinnedOrder, session: { id, startedAt } })

  it("orders by pinnedOrder ascending", () => {
    expect(comparePinned(subject("a", 2), subject("b", 1))).toBeGreaterThan(0)
    expect(comparePinned(subject("a", 1), subject("b", 2))).toBeLessThan(0)
  })

  it("sinks a legacy pin (no pinnedOrder) below an ordered one", () => {
    expect(comparePinned(subject("legacy", undefined), subject("ordered", 1))).toBeGreaterThan(0)
    expect(comparePinned(subject("ordered", 1), subject("legacy", undefined))).toBeLessThan(0)
  })

  it("breaks a legacy-vs-legacy tie by startedAt ascending, then id ascending", () => {
    expect(comparePinned(subject("new", undefined, "2026-01-02T00:00:00Z"), subject("old", undefined, "2026-01-01T00:00:00Z"))).toBeGreaterThan(0)
    expect(comparePinned(subject("b", undefined), subject("a", undefined))).toBeGreaterThan(0)
  })

  it("breaks an equal-pinnedOrder tie by startedAt ascending, then id ascending", () => {
    expect(comparePinned(subject("b", 1, "2026-01-02T00:00:00Z"), subject("a", 1, "2026-01-01T00:00:00Z"))).toBeGreaterThan(0)
    expect(comparePinned(subject("b", 1), subject("a", 1))).toBeGreaterThan(0)
  })
})

describe("movePinnedId", () => {
  const ids = ["a", "b", "c"]

  it("moves a row one slot up", () => {
    expect(movePinnedId(ids, "b", "up")).toEqual(["b", "a", "c"])
  })

  it("moves a row one slot down", () => {
    expect(movePinnedId(ids, "b", "down")).toEqual(["a", "c", "b"])
  })

  it("first row up is a no-op returning the same reference", () => {
    expect(movePinnedId(ids, "a", "up")).toBe(ids)
  })

  it("last row down is a no-op returning the same reference", () => {
    expect(movePinnedId(ids, "c", "down")).toBe(ids)
  })

  it("an unknown id is a no-op returning the same reference", () => {
    expect(movePinnedId(ids, "zz", "up")).toBe(ids)
  })

  it("does not mutate the input", () => {
    const input = ["a", "b", "c"]
    movePinnedId(input, "a", "down")
    expect(input).toEqual(["a", "b", "c"])
  })
})

