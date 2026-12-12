import { describe, expect, it } from "vitest"

import type { SessionDescriptor } from "../client/types.js"
import { STALL_AFTER_MS } from "./sessionsTree.logic.js"
import {
  buildStatusCounts,
  buildStatusText,
  dominantActivity,
  statusBarIcon,
  summarizeLive,
} from "./statusBar.logic.js"

const NOW = Date.parse("2026-07-16T12:00:00.000Z")

function session(over: Partial<SessionDescriptor> = {}): SessionDescriptor {
  return {
    id: "s1",
    kind: "agent-cli",
    workspaceSlug: "ws",
    command: "cmd",
    pid: 1,
    status: "running",
    startedAt: "2026-07-16T11:00:00.000Z",
    ...over,
  }
}

/** Blocked on the human with something to answer: a bare `awaitingInput` is
 *  the calm parked read, not needs-you. */
const ASKING = {
  awaitingInput: true,
  awaitingQuestion: { text: "proceed?", source: "heuristic" as const },
} satisfies Partial<SessionDescriptor>

/** Alive, mid-turn, and emitting — the honest "working" shape. */
function working(over: Partial<SessionDescriptor> = {}): SessionDescriptor {
  return session({
    busy: true,
    lastActivityAt: new Date(NOW - 1_000).toISOString(),
    ...over,
  })
}

describe("summarizeLive", () => {
  it("counts what sessions are DOING, not whether their process is up", () => {
    // The bug this replaces: nine alive sessions, none doing anything, and a
    // status bar reading "9 running" — which every reader takes as "9 agents
    // are working". They were all parked.
    const summary = summarizeLive(
      [
        session(),
        session({ id: "s2" }),
        session({ id: "s3" }),
        working({ id: "s4" }),
        session({ id: "s5", ...ASKING }),
        working({ id: "s6", lastActivityAt: new Date(NOW - STALL_AFTER_MS - 1_000).toISOString() }),
        // Finished sessions are history — never counted in a LIVE summary.
        session({ id: "s7", status: "exited" }),
        session({ id: "s8", status: "killed" }),
      ],
      NOW,
    )
    expect(summary.live).toHaveLength(6)
    expect(summary.idle).toBe(3)
    expect(summary.working).toBe(1)
    expect(summary.needsYou).toBe(1)
    expect(summary.stalled).toBe(1)
  })

  it("counts watched live sessions and surfaces a '· N watched' segment (#session-visibility)", () => {
    const summary = summarizeLive(
      [
        session({ watchers: 2 }),
        session({ id: "s2", watchers: 0 }),
        working({ id: "s3", watchers: 1 }),
        // A finished session is history — its stale watcher count is not counted.
        session({ id: "s4", status: "exited", watchers: 5 }),
      ],
      NOW,
    )
    expect(summary.watched).toBe(2)
    expect(buildStatusCounts(summary)).toContain("2 watched")
  })

  it("sums cost across live sessions only", () => {
    const summary = summarizeLive(
      [
        session({ costUsd: 1.5 }),
        session({ id: "s2", costUsd: 0.25 }),
        session({ id: "s3", status: "exited", costUsd: 99 }),
      ],
      NOW,
    )
    expect(summary.costUsd).toBeCloseTo(1.75)
  })

  it("treats a starting session as live, and as working rather than idle", () => {
    const summary = summarizeLive([session({ status: "starting" })], NOW)
    expect(summary.live).toHaveLength(1)
    // Booting is motion. It isn't `busy` — there's no turn in flight yet,
    // because there's no agent yet to run one — so this used to land in `idle`
    // and the status bar called a session that was coming up "parked". Same
    // lie as counting nine parked agents as "9 running", one axis over.
    expect(summary.working).toBe(1)
    expect(summary.idle).toBe(0)
  })
})

describe("waiting sessions", () => {
  it("counts a delegating parent, a watched session and a pending wait as waiting, apart from working and idle", () => {
    const summary = summarizeLive(
      [
        session({ id: "parent", childrenBusy: 2 }),
        session({ id: "watched", watchers: 1 }),
        session({
          id: "waits",
          waitingOn: [{ kind: "watch", label: "PR", target: { type: "url", id: "x", url: "https://example.test/pr/1" } }],
        }),
        session({ id: "quiet" }),
        working({ id: "busy" }),
      ],
      NOW,
    )
    expect(summary.waiting).toBe(3)
    expect(summary.working).toBe(1)
    expect(summary.idle).toBe(1)
    expect(buildStatusCounts(summary)).toBe("1 working · 3 waiting · 1 idle · 1 watched")
  })

  it("shows the dashed glyph when the only motion is waiting", () => {
    const summary = summarizeLive([session({ childrenBusy: 1 }), session({ id: "s2" })], NOW)
    expect(dominantActivity(summary)).toBe("waiting")
    expect(statusBarIcon(summary)).toBe("circle-dashed")
  })

  it("keeps pendingBgTasks alone out of waiting (an amber dead end, not a wake-up)", () => {
    const summary = summarizeLive([session({ pendingBgTasks: 2 })], NOW)
    expect(summary.waiting).toBe(0)
    expect(summary.parkedBg).toBe(1)
  })
})

describe("buildStatusText", () => {
  it("says idle when nothing is happening — the whole point", () => {
    const summary = summarizeLive([session(), session({ id: "s2" })], NOW)
    expect(buildStatusText(summary)).toBe("agentproto: 2 idle · $0.00")
  })

  it("leads with work when there is any", () => {
    const summary = summarizeLive([working(), session({ id: "s2", costUsd: 25.18 })], NOW)
    expect(buildStatusText(summary)).toBe("agentproto: 1 working · 1 idle · $25.18")
  })

  it("puts what needs a human first, ahead of everything else", () => {
    const summary = summarizeLive(
      [
        session({ ...ASKING }),
        working({ id: "s2" }),
        session({ id: "s3" }),
        working({ id: "s4", lastActivityAt: new Date(NOW - STALL_AFTER_MS - 1).toISOString() }),
      ],
      NOW,
    )
    // Urgency order, zeroes omitted: a glance answers "am I needed?" first.
    expect(buildStatusCounts(summary)).toBe("1 needs you · 1 stuck · 1 working · 1 idle")
  })

  it("agrees with itself on plurals", () => {
    const one = summarizeLive([session({ ...ASKING })], NOW)
    expect(buildStatusCounts(one)).toBe("1 needs you")
    const two = summarizeLive(
      [session({ ...ASKING }), session({ id: "s2", ...ASKING })],
      NOW,
    )
    expect(buildStatusCounts(two)).toBe("2 need you")
  })

  it("says so plainly when the daemon has nothing live, and drops the $0.00", () => {
    const summary = summarizeLive([session({ status: "exited" })], NOW)
    expect(buildStatusText(summary)).toBe("agentproto: no sessions")
  })
})

describe("parked-bg vs stalled (#601-adjacent)", () => {
  /** Alive, idle (turn ended), with background work from the last turn still
   *  outstanding — a healthy dead end, not a stall. */
  function parkedBg(over: Partial<SessionDescriptor> = {}): SessionDescriptor {
    return session({ busy: false, pendingBgTasks: 2, ...over })
  }

  it("counts a parked-bg session separately from a genuinely stalled one", () => {
    const summary = summarizeLive(
      [
        parkedBg(),
        working({ id: "s2", lastActivityAt: new Date(NOW - STALL_AFTER_MS - 1_000).toISOString() }),
      ],
      NOW,
    )
    expect(summary.parkedBg).toBe(1)
    expect(summary.stalled).toBe(1)
  })

  it("never lets a healthy parked-bg backlog inflate the 'stuck' count", () => {
    const summary = summarizeLive([parkedBg(), parkedBg({ id: "s2" }), parkedBg({ id: "s3" })], NOW)
    expect(summary.stalled).toBe(0)
    expect(summary.parkedBg).toBe(3)
    expect(buildStatusCounts(summary)).toBe("3 awaiting bg")
  })

  it("gives parked-bg its own status-bar segment, distinct from 'stuck'", () => {
    const summary = summarizeLive(
      [
        parkedBg(),
        working({ id: "s2", lastActivityAt: new Date(NOW - STALL_AFTER_MS - 1_000).toISOString() }),
      ],
      NOW,
    )
    expect(buildStatusCounts(summary)).toBe("1 stuck · 1 awaiting bg")
  })

  it("ranks stalled ahead of parked-bg for the dominant icon, both ahead of idle", () => {
    expect(dominantActivity(summarizeLive([parkedBg()], NOW))).toBe("parked-bg")
    expect(statusBarIcon(summarizeLive([parkedBg()], NOW))).toBe("clock")
    const both = summarizeLive(
      [parkedBg(), working({ id: "s2", lastActivityAt: new Date(NOW - STALL_AFTER_MS - 1_000).toISOString() })],
      NOW,
    )
    expect(dominantActivity(both)).toBe("stalled")
  })
})

describe("machine-origin sessions (gate reviews)", () => {
  // The incident this covers: 77 live `gate-review` sessions piled up and
  // inflated "working" as if the operator had 77 things mid-turn.
  it("excludes a live machine-origin session from needsYou/stalled/working/idle", () => {
    const summary = summarizeLive(
      [working({ id: "human" }), working({ id: "bot", origin: "gate" })],
      NOW,
    )
    expect(summary.working).toBe(1)
    expect(summary.live).toHaveLength(1)
    expect(summary.machineLive.map(s => s.id)).toEqual(["bot"])
  })

  it("still surfaces a wedged (stalled) gate session via machineLive, not the four counts", () => {
    const stalledGate = working({
      id: "bot",
      origin: "gate",
      lastActivityAt: new Date(NOW - STALL_AFTER_MS - 1_000).toISOString(),
    })
    const summary = summarizeLive([stalledGate], NOW)
    expect(summary.stalled).toBe(0)
    expect(summary.machineLive).toHaveLength(1)
    expect(buildStatusCounts(summary)).toBe("no sessions · 1 gate")
  })

  it("sums costUsd across human AND machine sessions", () => {
    const summary = summarizeLive(
      [working({ id: "human", costUsd: 1 }), working({ id: "bot", origin: "gate", costUsd: 0.5 })],
      NOW,
    )
    expect(summary.costUsd).toBeCloseTo(1.5)
  })

  it("appends a trailing '· N gate' segment to the counts, singular vs plural", () => {
    const one = summarizeLive([working({ id: "bot", origin: "gate" })], NOW)
    expect(buildStatusCounts(one)).toBe("no sessions · 1 gate")
    const two = summarizeLive(
      [working({ id: "bot1", origin: "gate" }), working({ id: "bot2", origin: "gate" })],
      NOW,
    )
    expect(buildStatusCounts(two)).toBe("no sessions · 2 gate")
  })

  it("shows cost in buildStatusText even when only a gate session is live", () => {
    const summary = summarizeLive([working({ id: "bot", origin: "gate", costUsd: 0.42 })], NOW)
    expect(buildStatusText(summary)).toBe("agentproto: no sessions · 1 gate · $0.42")
  })
})

describe("statusBarIcon", () => {
  it("shows the most demanding state, so the glyph is a claim and not decoration", () => {
    // The old `$(pulse)` throbbed identically whether nine agents were
    // mid-turn or fast asleep.
    expect(statusBarIcon(summarizeLive([session()], NOW))).toBe("circle-filled")
    expect(statusBarIcon(summarizeLive([working()], NOW))).toBe("loading~spin")
    expect(
      statusBarIcon(
        summarizeLive([working({ lastActivityAt: new Date(NOW - STALL_AFTER_MS - 1).toISOString() })], NOW),
      ),
    ).toBe("warning")
    expect(statusBarIcon(summarizeLive([session({ ...ASKING })], NOW))).toBe("question")
  })

  it("ranks needs-you over stuck over working over idle", () => {
    const all = summarizeLive(
      [
        session(),
        working({ id: "s2" }),
        working({ id: "s3", lastActivityAt: new Date(NOW - STALL_AFTER_MS - 1).toISOString() }),
        session({ id: "s4", ...ASKING }),
      ],
      NOW,
    )
    expect(dominantActivity(all)).toBe("needs-you")
  })
})
