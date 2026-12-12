/**
 * Unit tests for the pure session-status classifier (`session-status.ts`):
 * the truth table of every fine status in precedence order, the folds onto
 * presence and section, the counting rules, and a purity check on the BUILT
 * bundle (it must stay importable from a browser).
 */

import { readFileSync, existsSync } from "node:fs"
import { builtinModules } from "node:module"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it, expect } from "vitest"
import {
  FINE_STATUS_RANK,
  STALL_AFTER_MS,
  busierFineStatus,
  countSessions,
  deriveChildrenBusy,
  fineStatusFor,
  inAttentionGrace,
  isOlderThan,
  isOutcomeCompleted,
  presenceFor,
  presenceOf,
  sectionOf,
} from "../session-status.js"
import type {
  SessionFineStatus,
  SessionPresence,
  SessionSection,
  SessionStatusInput,
  SessionTreeRow,
} from "../session-status.js"

const NOW = 1_000_000_000_000
/** A timestamp `sec` seconds before NOW. */
const at = (sec: number): string => new Date(NOW - sec * 1000).toISOString()
const OPTS = { now: NOW, attentionDelaySec: 60 }
const live = (over: Partial<SessionStatusInput> = {}): SessionStatusInput => ({ status: "running", ...over })
const QUESTION = { text: "Proceed?", source: "structured" }
const TARGET = { type: "session", id: "other" } as const

interface Row {
  name: string
  input: SessionStatusInput
  fine: SessionFineStatus
  presence: SessionPresence
  section: SessionSection
}

/** One entry per row of the precedence table (15 rows; `working` appears twice,
 *  once for a turn in flight and once for the grace window). */
const TABLE: Row[] = [
  { name: "1 failed: status error", input: { status: "error" }, fine: "failed", presence: "attention", section: "failed" },
  { name: "1 failed: exited non-zero", input: { status: "exited", exitCode: 2 }, fine: "failed", presence: "attention", section: "failed" },
  { name: "1 failed: running but process gone", input: live({ processAlive: false }), fine: "failed", presence: "attention", section: "failed" },
  { name: "2 stopped: killed mid-turn", input: { status: "killed", killedMidTurn: true, turnsCompleted: 3 }, fine: "stopped", presence: "quiet", section: "earlier" },
  { name: "2 stopped: killed before any turn finished", input: { status: "killed", turnsCompleted: 0 }, fine: "stopped", presence: "quiet", section: "earlier" },
  { name: "3 done: clean exit", input: { status: "exited", exitCode: 0 }, fine: "done", presence: "quiet", section: "earlier" },
  { name: "3 done: killed after a finished turn", input: { status: "killed", exitCode: 143, turnsCompleted: 2 }, fine: "done", presence: "quiet", section: "earlier" },
  { name: "3 done: failure resolved as completed", input: { status: "error", outcome: { verdict: "done" } }, fine: "done", presence: "quiet", section: "earlier" },
  { name: "4 awaiting: held permission", input: live({ awaitingPermission: true, busy: true }), fine: "awaiting", presence: "attention", section: "needs-you" },
  { name: "4 awaiting: awaitingInput with a question", input: live({ awaitingInput: true, awaitingQuestion: QUESTION }), fine: "awaiting", presence: "attention", section: "needs-you" },
  { name: "5 stalled: daemon flagged", input: live({ busy: true, stalledSinceMs: NOW - 1000 }), fine: "stalled", presence: "attention", section: "attention" },
  { name: "5 stalled: older daemon, busy and silent", input: live({ busy: true, lastActivityAt: at(11 * 60) }), fine: "stalled", presence: "attention", section: "attention" },
  { name: "6 starting", input: { status: "starting" }, fine: "starting", presence: "running", section: "running" },
  { name: "7 working: turn in flight", input: live({ busy: true, lastActivityAt: at(5) }), fine: "working", presence: "running", section: "running" },
  { name: "7 working: blocked on a command is not stalled", input: live({ busy: true, blockedOn: "command", lastActivityAt: at(11 * 60) }), fine: "working", presence: "running", section: "running" },
  { name: "8 errored-turn", input: live({ lastTurnErroredAt: at(300) }), fine: "errored-turn", presence: "attention", section: "attention" },
  { name: "9 working: inside the grace window", input: live({ lastActivityAt: at(10) }), fine: "working", presence: "running", section: "running" },
  { name: "10 delegating", input: live({ childrenBusy: 2 }), fine: "delegating", presence: "tending", section: "waiting" },
  { name: "11 waiting-passive: waitingOn with a target", input: live({ waitingOn: [{ kind: "follow", target: TARGET }] }), fine: "waiting-passive", presence: "tending", section: "waiting" },
  { name: "11 waiting-passive: waitingOn with a deadline only", input: live({ waitingOn: [{ kind: "schedule", until: at(-600) }] }), fine: "waiting-passive", presence: "tending", section: "waiting" },
  { name: "11 waiting-passive: live background task", input: live({ backgroundTasks: [{ status: "running" }] }), fine: "waiting-passive", presence: "tending", section: "waiting" },
  { name: "12 bg-unwatched", input: live({ pendingBgTasks: 2 }), fine: "bg-unwatched", presence: "quiet", section: "quiet" },
  { name: "13 idle-awaiting", input: live({ awaitingInput: true }), fine: "idle-awaiting", presence: "quiet", section: "quiet" },
  { name: "14 parked", input: live({ watchers: 1 }), fine: "parked", presence: "tending", section: "waiting" },
  { name: "15 idle", input: live(), fine: "idle", presence: "quiet", section: "quiet" },
]

describe("fineStatusFor truth table", () => {
  for (const row of TABLE) {
    it(row.name, () => {
      expect(fineStatusFor(row.input, OPTS)).toBe(row.fine)
      expect(presenceOf(row.fine)).toBe(row.presence)
      expect(sectionOf(row.fine)).toBe(row.section)
      expect(presenceFor(row.input, OPTS)).toBe(row.presence)
    })
  }

  it("covers every fine status", () => {
    const covered = new Set(TABLE.map(r => r.fine))
    expect([...covered].sort()).toEqual(Object.keys(FINE_STATUS_RANK).sort())
  })
})

describe("fineStatusFor precedence", () => {
  it("a held permission outranks stalled and working", () => {
    expect(fineStatusFor(live({ awaitingPermission: true, busy: true, stalledSinceMs: NOW }), OPTS)).toBe("awaiting")
  })

  it("awaitingInput without a question never reads awaiting", () => {
    expect(fineStatusFor(live({ awaitingInput: true }), OPTS)).toBe("idle-awaiting")
    expect(fineStatusFor(live({ awaitingInput: true, awaitingPermission: true }), OPTS)).toBe("awaiting")
  })

  it("stalled outranks a turn in flight", () => {
    expect(fineStatusFor(live({ busy: true, stalledSinceMs: NOW - 5 }), OPTS)).toBe("stalled")
  })

  it("the fallback stall rule honours the threshold and blockedOn", () => {
    expect(fineStatusFor(live({ busy: true, lastActivityAt: at(STALL_AFTER_MS / 1000) }), OPTS)).toBe("working")
    expect(fineStatusFor(live({ busy: true, lastActivityAt: at(STALL_AFTER_MS / 1000 + 1) }), OPTS)).toBe("stalled")
    expect(
      fineStatusFor(live({ busy: true, blockedOn: "subagent", lastActivityAt: at(STALL_AFTER_MS / 1000 + 1) }), OPTS),
    ).toBe("working")
  })

  it("a turn in flight outranks an errored last turn", () => {
    expect(fineStatusFor(live({ busy: true, lastTurnErroredAt: at(5) }), OPTS)).toBe("working")
  })

  it("errored-turn outranks the grace window", () => {
    expect(fineStatusFor(live({ lastTurnErroredAt: at(5), lastActivityAt: at(5) }), OPTS)).toBe("errored-turn")
  })

  it("grace outranks delegating, waiting and parked", () => {
    expect(fineStatusFor(live({ lastActivityAt: at(5), childrenBusy: 1, watchers: 2 }), OPTS)).toBe("working")
  })

  it("delegating outranks waiting-passive, which outranks bg-unwatched, idle-awaiting and parked", () => {
    const wait = [{ kind: "watch" as const, target: { type: "url" as const, id: "pr", url: "https://example.test/pr/1" } }]
    expect(fineStatusFor(live({ childrenBusy: 1, waitingOn: wait }), OPTS)).toBe("delegating")
    expect(fineStatusFor(live({ waitingOn: wait, pendingBgTasks: 1, awaitingInput: true, watchers: 1 }), OPTS)).toBe("waiting-passive")
    expect(fineStatusFor(live({ pendingBgTasks: 1, awaitingInput: true, watchers: 1 }), OPTS)).toBe("bg-unwatched")
    expect(fineStatusFor(live({ awaitingInput: true, watchers: 1 }), OPTS)).toBe("idle-awaiting")
  })

  it("live background tasks win over a pending-bg heuristic count", () => {
    expect(fineStatusFor(live({ pendingBgTasks: 3, backgroundTasks: [{ status: "running" }] }), OPTS)).toBe("waiting-passive")
  })

  it("settled background tasks do not keep a session waiting", () => {
    expect(
      fineStatusFor(live({ backgroundTasks: [{ status: "completed" }, { status: "failed" }, { status: "stopped" }] }), OPTS),
    ).toBe("idle")
  })

  it("broad waits (no target, no deadline) are listed but do not change the state", () => {
    expect(fineStatusFor(live({ waitingOn: [{ kind: "follow", label: "all sessions" }] }), OPTS)).toBe("idle")
  })

  it("an empty waitingOn is idle", () => {
    expect(fineStatusFor(live({ waitingOn: [] }), OPTS)).toBe("idle")
  })

  it("a crashed running row resolved as completed reads done", () => {
    expect(fineStatusFor(live({ processAlive: false, outcome: { verdict: "done" } }), OPTS)).toBe("done")
  })

  it("processAlive false only matters on a running row", () => {
    expect(fineStatusFor({ status: "exited", exitCode: 0, processAlive: false }, OPTS)).toBe("done")
    expect(fineStatusFor({ status: "starting", processAlive: false }, OPTS)).toBe("starting")
  })

  it("a killed row's SIGTERM exit code is not a failure", () => {
    expect(fineStatusFor({ status: "killed", exitCode: 143, turnsCompleted: 1 }, OPTS)).toBe("done")
  })

  it("an operator-completed relabel wins over an error", () => {
    expect(
      fineStatusFor({ status: "exited", exitCode: 1, outcome: { termination: { reason: "operator-completed" } } }, OPTS),
    ).toBe("done")
    expect(fineStatusFor({ status: "error", outcome: { verdict: "partial" } }, OPTS)).toBe("failed")
  })
})

describe("presenceFor behaviour (the four-state fold)", () => {
  it("awaitingInput without a question is quiet; a held permission stays attention", () => {
    expect(presenceFor(live({ awaitingInput: true }), OPTS)).toBe("quiet")
    expect(presenceFor(live({ awaitingPermission: true }), OPTS)).toBe("attention")
  })

  it("pendingBgTasks alone is quiet", () => {
    expect(presenceFor(live({ pendingBgTasks: 2 }), OPTS)).toBe("quiet")
  })

  it("live backgroundTasks read tending", () => {
    expect(presenceFor(live({ backgroundTasks: [{ status: "running" }] }), OPTS)).toBe("tending")
  })

  it("busy plus stalledSinceMs reads attention", () => {
    expect(presenceFor(live({ busy: true, stalledSinceMs: NOW - 1 }), OPTS)).toBe("attention")
  })

  it("an idle session with watchers reads tending", () => {
    expect(presenceFor(live({ watchers: 1 }), OPTS)).toBe("tending")
  })

  it("an idle session with a non-empty waitingOn reads tending", () => {
    expect(presenceFor(live({ waitingOn: [{ kind: "follow", target: TARGET }] }), OPTS)).toBe("tending")
  })

  it("a running row with processAlive false reads attention", () => {
    expect(presenceFor(live({ processAlive: false, lastActivityAt: at(5) }), OPTS)).toBe("attention")
  })

  it("a delegating parent reads tending", () => {
    expect(presenceFor(live({ childrenBusy: 1 }), OPTS)).toBe("tending")
  })
})

describe("inAttentionGrace / isOlderThan", () => {
  it("grace is true only while the last event is younger than the delay", () => {
    expect(inAttentionGrace({ lastActivityAt: at(59) }, OPTS)).toBe(true)
    expect(inAttentionGrace({ lastActivityAt: at(60) }, OPTS)).toBe(false)
    expect(inAttentionGrace({ lastOutputAt: at(5) }, OPTS)).toBe(true)
    expect(inAttentionGrace({}, OPTS)).toBe(false)
    expect(inAttentionGrace({ lastActivityAt: at(1) }, { now: NOW, attentionDelaySec: 0 })).toBe(false)
  })

  it("isOlderThan measures from lastActivityAt then lastOutputAt", () => {
    const day = 24 * 3600 * 1000
    expect(isOlderThan({ lastActivityAt: at(25 * 3600) }, day, NOW)).toBe(true)
    expect(isOlderThan({ lastActivityAt: at(23 * 3600) }, day, NOW)).toBe(false)
    expect(isOlderThan({ lastOutputAt: at(25 * 3600) }, day, NOW)).toBe(true)
    expect(isOlderThan({}, day, NOW)).toBe(false)
    expect(isOlderThan({ lastActivityAt: "garbage" }, day, NOW)).toBe(false)
  })
})

describe("rank", () => {
  it("busierFineStatus keeps the busier one, ties keep the first", () => {
    expect(busierFineStatus("idle", "working")).toBe("working")
    expect(busierFineStatus("working", "idle")).toBe("working")
    expect(busierFineStatus("delegating", "waiting-passive")).toBe("delegating")
    expect(busierFineStatus("done", "stopped")).toBe("stopped")
  })
})

describe("isOutcomeCompleted", () => {
  it("recognises both resolution shapes and nothing else", () => {
    expect(isOutcomeCompleted(undefined)).toBe(false)
    expect(isOutcomeCompleted({})).toBe(false)
    expect(isOutcomeCompleted({ verdict: "done" })).toBe(true)
    expect(isOutcomeCompleted({ termination: { reason: "operator-completed" } })).toBe(true)
    expect(isOutcomeCompleted({ verdict: "partial" })).toBe(false)
  })
})

describe("deriveChildrenBusy", () => {
  it("counts mid-turn descendants against every ancestor, once per row", () => {
    const rows: SessionTreeRow[] = [
      { id: "root", status: "running" },
      { id: "kid", parentSessionId: "root", status: "running" },
      { id: "grandkid", parentSessionId: "kid", status: "running", busy: true },
      { id: "sibling", parentSessionId: "root", status: "running", busy: true },
      { id: "dead", parentSessionId: "root", status: "exited", busy: true },
    ]
    const counts = deriveChildrenBusy(rows)
    expect(counts.get("root")).toBe(2)
    expect(counts.get("kid")).toBe(1)
    expect(counts.has("grandkid")).toBe(false)
  })

  it("survives a parent cycle", () => {
    const rows: SessionTreeRow[] = [
      { id: "a", parentSessionId: "b", status: "running", busy: true },
      { id: "b", parentSessionId: "a", status: "running", busy: true },
    ]
    const counts = deriveChildrenBusy(rows)
    expect(counts.get("a")).toBe(1)
    expect(counts.get("b")).toBe(1)
  })
})

describe("countSessions", () => {
  const family: SessionTreeRow[] = [
    { id: "parent", status: "running" },
    { id: "c-working", parentSessionId: "parent", status: "running", busy: true, lastActivityAt: at(5) },
    { id: "c-idle", parentSessionId: "parent", status: "running", lastActivityAt: at(3600) },
    { id: "c-done", parentSessionId: "parent", status: "exited", exitCode: 0 },
  ]

  it("a parent with three children counts each session once, in its own state", () => {
    const c = countSessions(family, OPTS)
    expect(c.total).toBe(4)
    expect(c.live).toBe(3)
    // The delegating parent is Waiting; only its busy child is Running; the
    // idle child is Quiet; the finished child is Earlier.
    expect(c.bySection.running).toBe(1)
    expect(c.bySection.waiting).toBe(1)
    expect(c.bySection.quiet).toBe(1)
    expect(c.bySection.earlier).toBe(1)
    expect(c.byFine.delegating).toBe(1)
    expect(c.byFine.working).toBe(1)
    expect(c.byFine.idle).toBe(1)
    expect(c.byFine.done).toBe(1)
    expect(c.byPresence).toEqual({ running: 1, tending: 1, attention: 0, quiet: 2 })
  })

  it("every bucket sums to the total", () => {
    const c = countSessions(family, OPTS)
    const sum = (r: Record<string, number>): number => Object.values(r).reduce((a, b) => a + b, 0)
    expect(sum(c.byFine)).toBe(c.total)
    expect(sum(c.byPresence)).toBe(c.total)
    expect(sum(c.bySection)).toBe(c.total)
  })

  it("a server-provided childrenBusy wins over the derived one", () => {
    const rows: SessionTreeRow[] = [{ id: "p", status: "running", childrenBusy: 0 }, { id: "k", parentSessionId: "p", status: "running", busy: true }]
    expect(countSessions(rows, OPTS).byFine.delegating).toBe(0)
  })

  it("a crashed running row is not live", () => {
    const c = countSessions([{ id: "x", status: "running", processAlive: false }], OPTS)
    expect(c.live).toBe(0)
    expect(c.byFine.failed).toBe(1)
  })

  it("an empty set counts to zero everywhere", () => {
    const c = countSessions([], OPTS)
    expect(c.total).toBe(0)
    expect(c.live).toBe(0)
    expect(Object.values(c.byFine).every(n => n === 0)).toBe(true)
  })
})

describe("purity of the built bundle", () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const built = join(here, "..", "..", "dist", "session-status.mjs")
  const source = join(here, "..", "session-status.ts")

  /** Every module specifier the file imports, statically or dynamically. */
  function specifiers(code: string): string[] {
    const out: string[] = []
    const re = /(?:^|[\s;}])(?:import|export)\s*(?:[^'"()]*?\sfrom\s*)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)|require\(\s*["']([^"']+)["']\s*\)/g
    for (const m of code.matchAll(re)) out.push((m[1] ?? m[2] ?? m[3])!)
    return out
  }
  const isNode = (spec: string): boolean =>
    spec.startsWith("node:") || builtinModules.includes(spec.replace(/\/.*$/, "")) || builtinModules.includes(spec)

  it("a fresh bundle of the entry imports no Node builtin and no other package", async () => {
    // Bundle the entry exactly as the package build would (esbuild, which
    // tsup depends on), so the guarantee is enforced on an unbuilt tree too.
    const requireFromHere = createRequire(import.meta.url)
    const requireFromTsup = createRequire(dirname(requireFromHere.resolve("tsup/package.json")) + "/")
    // esbuild is not a direct dependency (it ships with tsup), so type just
    // the slice used here.
    const esbuild = requireFromTsup("esbuild") as {
      build(options: Record<string, unknown>): Promise<{ outputFiles: Array<{ text: string }> }>
    }
    const result = await esbuild.build({
      entryPoints: [source],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      logLevel: "silent",
    })
    expect(result.outputFiles).toHaveLength(1)
    expect(specifiers(result.outputFiles[0]!.text)).toEqual([])
  })

  // The shipped artifact too, when the tree is built
  // (`pnpm --filter @agentproto/runtime build`).
  it.skipIf(!existsSync(built))("the built dist/session-status.mjs imports no Node builtin and no other package", () => {
    const specs = specifiers(readFileSync(built, "utf8"))
    expect(specs.filter(isNode)).toEqual([])
    expect(specs).toEqual([])
  })

  it("the source imports nothing at runtime", () => {
    const code = readFileSync(source, "utf8")
    expect(specifiers(code.replace(/import type[^\n]*\n/g, ""))).toEqual([])
  })

  const presenceBuilt = join(here, "..", "..", "dist", "session-presence.mjs")
  it.skipIf(!existsSync(presenceBuilt))("the detector flags the presence entry (it pulls in config and fs)", () => {
    expect(specifiers(readFileSync(presenceBuilt, "utf8")).some(isNode)).toBe(true)
  })
})
