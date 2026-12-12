/**
 * Unit tests for the pure status-rendering helpers in `commands/sessions.ts`
 * (`isStaleRunning` / `statusBadge` / `statusLabel` / `statusColour`) — the
 * bits that decide how the dashboard shows presence. The badges are now driven
 * by the SHARED four-state presence classifier (`presenceFor` in
 * @agentproto/runtime/session-presence): ● running (turning or just-finished,
 * still inside the grace window), ◐ tending (idle but busy through children /
 * background tasks), ?/!/✗ attention (something is waiting on the human), ○
 * quiet (parked). `isStaleRunning` stays a pure dead-pid lifecycle flag.
 */

import { describe, it, expect } from "vitest"
import {
  isStaleRunning,
  statusBadge,
  statusLabel,
  statusColour,
  provisioningLabel,
  totalsLine,
} from "../commands/sessions.js"
import { countSessions } from "@agentproto/runtime/session-status"

/** Bare live descriptor — turn idle, nothing pending, out of grace. */
/** A question derived from the session's last output — what makes an
 *  `awaitingInput` flag something a human can actually answer. */
const QUESTION = { text: "Proceed?", source: "heuristic" }

const live = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  status: "running",
  busy: false,
  ...over,
})

describe("isStaleRunning", () => {
  it("is true only for status=running with a confirmed-dead process", () => {
    expect(isStaleRunning({ status: "running", processAlive: false })).toBe(true)
  })

  it("is false when the process is alive", () => {
    expect(isStaleRunning({ status: "running", processAlive: true })).toBe(false)
  })

  it("is false when processAlive is unknown (no pid to check)", () => {
    expect(isStaleRunning({ status: "running", processAlive: undefined })).toBe(false)
  })

  it("is false for non-running statuses even with a dead pid", () => {
    expect(isStaleRunning({ status: "exited", processAlive: false })).toBe(false)
    expect(isStaleRunning({ status: "killed", processAlive: false })).toBe(false)
  })
})

describe("statusBadge — shared presence classifier", () => {
  it("prioritises the stale warning over every presence state", () => {
    expect(
      statusBadge(live({ processAlive: false, busy: true, awaitingInput: true })),
    ).toBe("⚠")
  })

  it("shows the busy dot for a turning session", () => {
    expect(statusBadge(live({ busy: true }))).toBe("●")
  })

  it("shows the running dot for a session still inside the grace window after a turn", () => {
    expect(
      statusBadge(live({ lastActivityAt: new Date(Date.now() - 5_000).toISOString() })),
    ).toBe("●")
  })

  it("shows a question mark when awaiting input with a question to answer", () => {
    expect(statusBadge(live({ awaitingInput: true, awaitingQuestion: QUESTION }))).toBe("?")
  })

  it("shows ? (idle-awaiting) when awaitingInput carries no question", () => {
    expect(statusBadge(live({ awaitingInput: true }))).toBe("?")
  })

  it("shows '!' for a held permission and prioritises it over busy/awaitingInput", () => {
    expect(statusBadge(live({ awaitingPermission: true }))).toBe("!")
    // A held permission is the strongest live signal — even mid-turn/awaiting.
    expect(statusBadge(live({ busy: true, awaitingInput: true, awaitingPermission: true }))).toBe("!")
  })

  it("shows the half dot (◐) for an idle session tending its busy children", () => {
    expect(statusBadge(live({ childrenBusy: 2 }))).toBe("◐")
  })

  it("shows the half dot (◐) for a session waiting on live background tasks", () => {
    expect(statusBadge(live({ backgroundTasks: [{ status: "running" }] }))).toBe("◐")
  })

  it("shows ◌ for pendingBgTasks alone (no wake-up path)", () => {
    expect(statusBadge(live({ pendingBgTasks: 1 }))).toBe("◌")
  })

  it("shows ✗ for the adapter's own last-turn in-band failure", () => {
    expect(
      statusBadge(live({ lastTurnErroredAt: new Date(Date.now() - 5_000).toISOString() })),
    ).toBe("✗")
  })

  it("shows the hollow dot for a parked (quiet) running session", () => {
    expect(statusBadge(live({}))).toBe("○")
    expect(statusBadge(live({ busy: true, awaitingPermission: true }))).not.toBe("○")
  })

  it("is empty for terminal statuses — the raw status word is shown instead", () => {
    expect(statusBadge(live({ status: "exited" }))).toBe("")
    expect(statusBadge(live({ status: "killed" }))).toBe("")
  })
})

describe("statusLabel", () => {
  it("appends the badge to the bare status for a live session", () => {
    expect(statusLabel(live({ busy: true }))).toBe("running ●")
    expect(statusLabel(live({ awaitingInput: true, awaitingQuestion: QUESTION }))).toBe("running ?")
    expect(statusLabel(live({ childrenBusy: 1 }))).toBe("running ◐")
  })

  it("appends the stale warning when the process is dead", () => {
    expect(statusLabel(live({ processAlive: false }))).toBe("running ⚠")
  })

  it("returns the bare status for a terminal session", () => {
    expect(statusLabel(live({ status: "exited" }))).toBe("exited")
  })
})

describe("statusColour", () => {
  it("renders a stale running session in amber, not the healthy green", () => {
    expect(statusColour(live({ processAlive: false }))).toBe("\x1b[33m")
    expect(statusColour(live({ processAlive: true }))).toBe("\x1b[2m") // healthy quiet is dim
  })

  it("greens running and tending, ambers attention, dims quiet", () => {
    expect(statusColour(live({ busy: true }))).toBe("\x1b[32m")
    expect(statusColour(live({ childrenBusy: 1 }))).toBe("\x1b[32m")
    expect(statusColour(live({ awaitingInput: true, awaitingQuestion: QUESTION }))).toBe("\x1b[33m")
    expect(statusColour(live({}))).toBe("\x1b[2m")
  })

  it("keeps killed/error red, starting yellow, exited dim", () => {
    expect(statusColour(live({ status: "killed" }))).toBe("\x1b[31m")
    expect(statusColour(live({ status: "error" }))).toBe("\x1b[31m")
    expect(statusColour(live({ status: "starting" }))).toBe("\x1b[33m")
    expect(statusColour(live({ status: "exited" }))).toBe("\x1b[2m")
  })
})

describe("provisioning progress on a starting row", () => {
  it("provisioningLabel: queued with a position, queued without one, else the phase", () => {
    expect(provisioningLabel({ state: "queued", position: 2, phase: "deps" })).toBe("queued #2")
    expect(provisioningLabel({ state: "queued", phase: "deps" })).toBe("queued")
    expect(provisioningLabel({ state: "running", phase: "deps" })).toBe("deps")
    expect(provisioningLabel({ state: "running" })).toBe("provisioning")
    expect(provisioningLabel(undefined)).toBe("")
  })

  it("statusLabel shows where a starting session stands in the queue", () => {
    expect(statusLabel({ status: "starting", provisioning: { state: "queued", position: 3, phase: "deps" } })).toBe(
      "starting queued #3",
    )
    expect(statusLabel({ status: "starting", provisioning: { state: "running", phase: "setup" } })).toBe(
      "starting setup",
    )
  })

  it("a terminal row ignores a stale provisioning field", () => {
    expect(statusLabel({ status: "killed", provisioning: { state: "queued", position: 1 } })).toBe("killed")
  })
})

describe("shared classifier rendering — passive waits, stalls, totals", () => {
  const ref = (label: string) => ({ kind: "follow", label, target: { type: "session", id: label } })

  it("shows ◐ and a waits suffix for a session with waitingOn", () => {
    const row = live({ waitingOn: [ref("worker-1")] })
    expect(statusBadge(row)).toBe("◐")
    expect(statusLabel(row)).toBe("running ◐ waits: worker-1")
  })

  it("adds +N for the remaining waits and the daemon overflow count", () => {
    const row = live({ waitingOn: [ref("a"), ref("b")], waitingOnMore: 3 })
    expect(statusLabel(row)).toBe("running ◐ waits: a +4")
  })

  it("leaves supervisor entries out of the waits suffix (someone waits on this session)", () => {
    const supervisor = { kind: "supervisor", label: "sup-1", target: { type: "session", id: "sup-1" } }
    expect(statusLabel(live({ waitingOn: [supervisor] }))).not.toContain("waits:")
    expect(statusLabel(live({ waitingOn: [supervisor, ref("worker-1")] }))).toContain("waits: worker-1")
    expect(statusLabel(live({ waitingOn: [supervisor, ref("worker-1")] }))).not.toContain("+")
  })

  it("flags a stalled session with the attention badge and a stalled word", () => {
    const row = live({ busy: true, stalledSinceMs: Date.now() - 1000 })
    expect(statusBadge(row)).toBe("!")
    expect(statusLabel(row)).toContain("stalled")
  })

  it("shows idle-awaiting and pending background tasks distinctly", () => {
    expect(statusLabel(live({ awaitingInput: true }))).toContain("idle-awaiting")
    const bg = live({ pendingBgTasks: 2 })
    expect(statusBadge(bg)).toBe("◌")
    expect(statusLabel(bg)).toContain("bg-unwatched")
  })

  it("totalsLine matches countSessions on the same rows", () => {
    const rows = [
      { id: "a", status: "running", busy: true },
      { id: "b", status: "running", waitingOn: [ref("x")] },
      { id: "c", status: "exited", turnsCompleted: 1 },
    ] as never[]
    const c = countSessions(rows)
    expect(c.total).toBe(3)
    const line = totalsLine(rows)
    expect(line.startsWith("3 sessions")).toBe(true)
    for (const [fine, n] of Object.entries(c.byFine)) {
      if (n > 0) expect(line).toContain(`${n} ${fine}`)
    }
  })
})
