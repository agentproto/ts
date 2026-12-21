/**
 * Unit tests for the daemon PR-provenance RECONCILER
 * (pr-provenance-reconciler.ts). Uses a REAL event bus (so `on`/`emit` are
 * exercised as wired) with fake registry / resolver / gh runner. The handlers
 * schedule the reconcile fire-and-forget, so each test awaits a macrotask tick
 * (`flush`) after emitting to let the async reconcile settle.
 */

import { describe, expect, it, vi } from "vitest"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSessionEventBus, type SessionEvent } from "../sessions/event-bus.js"
import {
  createPrProvenanceReconciler,
  type OpenPrResolver,
  type ReconcilerRegistry,
  type ReconcilerSession,
} from "../git/provenance-reconciler.js"
import type { GhRunner } from "../git/provenance-stamp.js"
import type { ToolCallRecord } from "../tools/tool-call-record.js"
import { MARKER } from "../git/provenance.js"

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

const PR = { number: 42, url: "https://github.com/o/r/pull/42" }

function execSession(over: Partial<ReconcilerSession> = {}): ReconcilerSession {
  return {
    id: "sess_exec",
    kind: "agent-cli",
    cwd: "/wt",
    harness: "claude-code",
    adapterSlug: "claude-code",
    parentSessionId: "sess_super",
    ...over,
  }
}

const SUPER: ReconcilerSession = { id: "sess_super", kind: "agent-cli", cwd: "/" }

function fakeRegistry(sessions: ReconcilerSession[]): {
  reg: ReconcilerRegistry
  recorded: Array<{ sessionId: string; number: number; url: string }>
} {
  const recorded: Array<{ sessionId: string; number: number; url: string }> = []
  const reg: ReconcilerRegistry = {
    get: id => sessions.find(s => s.id === id),
    list: () => sessions,
    recordOpenedPr: (sessionId, input) => {
      recorded.push({ sessionId, number: input.number, url: input.url })
      // Mirror the real registry: the session now carries the PR, which the
      // reconciler's dedupe path reads on the next event.
      const s = sessions.find(x => x.id === sessionId)
      if (s) s.openedPrs = [...(s.openedPrs ?? []), { url: input.url }]
      return undefined
    },
  }
  return { reg, recorded }
}

const okRun: GhRunner = async args =>
  args[1] === "view" ? { exitCode: 0, stdout: "Body." } : { exitCode: 0, stdout: "" }

const turnEnd = (sessionId: string, empty = false): SessionEvent => ({
  type: "session:turn-end",
  sessionId,
  awaitingInput: false,
  ts: "t",
  ...(empty ? { empty: true } : {}),
})

const exited = (sessionId: string): SessionEvent => ({
  type: "session:exited",
  sessionId,
  status: "exited",
  ts: "t",
})

describe("createPrProvenanceReconciler", () => {
  it("stamps once on turn-end when an open PR exists, then dedupes", async () => {
    const { reg, recorded } = fakeRegistry([execSession(), SUPER])
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => PR)
    const editBodies: string[] = []
    const run: GhRunner = async args => {
      if (args[0] === "api") return { exitCode: 1, stdout: "" }
      if (args[1] === "view") return { exitCode: 0, stdout: "Body." }
      if (args[1] === "edit") editBodies.push(args[4] as string)
      return { exitCode: 0, stdout: "" }
    }
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({ registry: reg,
      listToolCalls: async () => [], sessionEvents: bus, resolveOpenPr, run })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    expect(recorded).toEqual([{ sessionId: "sess_exec", number: 42, url: PR.url }])
    expect(editBodies).toHaveLength(1)
    expect(editBodies[0]).toContain(MARKER)
    expect(editBodies[0]).toContain("supervisor `sess_super`")

    // A later event re-polls but de-dupes by url — no second stamp.
    bus.emit(exited("sess_exec"))
    await flush()
    expect(recorded).toHaveLength(1)
    expect(resolveOpenPr).toHaveBeenCalledTimes(2)
  })

  it("stamps each distinct PR a session opens (multi-PR)", async () => {
    const { reg, recorded } = fakeRegistry([execSession(), SUPER])
    const A = { number: 42, url: "https://github.com/o/r/pull/42" }
    const B = { number: 43, url: "https://github.com/o/r/pull/43" }
    let call = 0
    const resolveOpenPr: OpenPrResolver = async () => (call++ === 0 ? A : B)
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({ registry: reg,
      listToolCalls: async () => [], sessionEvents: bus, resolveOpenPr, run: okRun })

    bus.emit(turnEnd("sess_exec"))
    await flush()
    bus.emit(exited("sess_exec")) // terminal → bypasses the turn-end throttle
    await flush()

    expect(recorded.map(r => r.url)).toEqual([A.url, B.url])
  })

  it("does not re-stamp a PR already recorded on the descriptor", async () => {
    const { reg, recorded } = fakeRegistry([execSession({ openedPrs: [{ url: PR.url }] })])
    const edits: number[] = []
    const run: GhRunner = async args => {
      if (args[0] === "api") return { exitCode: 1, stdout: "" }
      if (args[1] === "edit") edits.push(1)
      return { exitCode: 0, stdout: "Body." }
    }
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => PR)
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({ registry: reg,
      listToolCalls: async () => [], sessionEvents: bus, resolveOpenPr, run })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    // Resolved, then de-duped by url against openedPrs — no view/edit/record.
    expect(resolveOpenPr).toHaveBeenCalledTimes(1)
    expect(edits).toHaveLength(0)
    expect(recorded).toHaveLength(0)
  })

  it("does nothing when no open PR exists on turn-end", async () => {
    const { recorded, reg } = fakeRegistry([execSession()])
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => null)
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({ registry: reg,
      listToolCalls: async () => [], sessionEvents: bus, resolveOpenPr, run: okRun })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    expect(resolveOpenPr).toHaveBeenCalledTimes(1)
    expect(recorded).toHaveLength(0)
  })

  it("throttles repeated turn-end polls for the same session", async () => {
    const { reg } = fakeRegistry([execSession()])
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => null)
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({ registry: reg,
      listToolCalls: async () => [], sessionEvents: bus, resolveOpenPr, run: okRun })

    bus.emit(turnEnd("sess_exec"))
    await flush()
    bus.emit(turnEnd("sess_exec"))
    await flush()

    // Second turn-end lands within the throttle window → one poll only.
    expect(resolveOpenPr).toHaveBeenCalledTimes(1)
  })

  it("skips silent no-op turns and non-agent-cli sessions", async () => {
    const { reg } = fakeRegistry([execSession(), execSession({ id: "sess_cmd", kind: "command" })])
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => PR)
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({ registry: reg,
      listToolCalls: async () => [], sessionEvents: bus, resolveOpenPr, run: okRun })

    bus.emit(turnEnd("sess_exec", true)) // empty turn
    bus.emit(turnEnd("sess_cmd")) // not agent-cli
    await flush()

    expect(resolveOpenPr).not.toHaveBeenCalled()
  })

  it("refreshes cost on an EMPTY turn-end — adapters (e.g. OpenRouter-routed opencode) that settle spend on a trailing no-op turn must not go unstamped forever", async () => {
    // Mirrors a real opencode/openrouter session: the PR-creating turn stamps
    // a footer with no amount (cost not known yet), then a LATER turn
    // reports zero assistant text / zero tool calls (so `ev.empty === true`)
    // but is exactly when the adapter's cost becomes known. PR discovery
    // (resolveOpenPr) correctly stays skipped on an empty turn — there's
    // nothing new to find — but the cost refresh must still run.
    const session = execSession({
      harness: "opencode",
      adapterSlug: "opencode",
      openedPrs: [{ url: PR.url, number: PR.number }],
    })
    const { reg } = fakeRegistry([session, SUPER])
    let body =
      "Body.\n\n---\n<sub>🤖 **" +
      MARKER +
      "** — PR · session `sess_exec` · opencode · model `openrouter/z-ai/glm-5.3-flash` · host `mac.home` · cwd `agentproto/e2b-template-baked`</sub>"
    const edits: string[] = []
    const run: GhRunner = async args => {
      if (args[0] === "api") return { exitCode: 1, stdout: "" }
      if (args[1] === "view") return { exitCode: 0, stdout: body }
      if (args[1] === "edit") {
        body = args[4] as string
        edits.push(body)
      }
      return { exitCode: 0, stdout: "" }
    }
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => null)
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr,
      run,
    })

    // The session learns its adapter-reported cost, then reports it on a
    // trailing turn with no new output — `empty: true`.
    session.costUsd = 0.0971799
    bus.emit(turnEnd("sess_exec", true))
    await flush()

    // Discovery correctly never runs on an empty turn...
    expect(resolveOpenPr).not.toHaveBeenCalled()
    // ...but the footer IS refreshed with the now-known cost.
    expect(edits.length).toBe(1)
    expect(edits[0]).toContain("$0.0972")
  })

  it("recognizes a gh-PATH-shim-stamped PR as its own, records it (never happened before), then upgrades once cost is known", async () => {
    // The REAL end-to-end gap this closes: `provenance.wrapGh` stamps a THIN
    // footer (gh-provenance-shim.ts — session/adapter/model/host/cwd only)
    // the instant `gh pr create` returns, entirely outside the daemon. By
    // the time this session's first turn ends, the PR already carries a
    // footer naming it — but `openedPrs` has never heard of it, so the
    // cost-refresh below (which only iterates `openedPrs`) had nothing to
    // find, for ANY adapter (this isn't opencode-specific — the shim runs
    // for every local session regardless of harness).
    const session = execSession({ harness: "opencode", adapterSlug: "opencode", model: "openrouter/z-ai/glm-5.3-flash" })
    const { reg, recorded } = fakeRegistry([session, SUPER])
    let body =
      "Some PR body.\n\n---\n<sub>🤖 **" +
      MARKER +
      "** — PR · session `sess_exec` · opencode · model `openrouter/z-ai/glm-5.3-flash` · host `mac.home` · cwd `agentproto/e2b-template-baked`</sub>"
    const edits: string[] = []
    const run: GhRunner = async args => {
      if (args[0] === "api") return { exitCode: 1, stdout: "" }
      if (args[1] === "view") return { exitCode: 0, stdout: body }
      if (args[1] === "edit") {
        body = args[4] as string
        edits.push(body)
      }
      return { exitCode: 0, stdout: "" }
    }
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: async () => PR,
      run,
    })

    // First turn-end: Lane B (branch resolution) finds the shim-stamped PR.
    // Recognized as OUR OWN session → recorded — but no cost known yet and
    // this fixture carries no tokens either, so genuinely nothing to
    // upgrade.
    bus.emit(turnEnd("sess_exec"))
    await flush()
    expect(recorded).toEqual([{ sessionId: "sess_exec", number: PR.number, url: PR.url }])
    expect(edits).toEqual([])

    // Cost becomes known → the reconciler's cost-refresh can now find this
    // PR via `openedPrs` (it couldn't before this fix) and re-renders it.
    session.costUsd = 0.0971799
    bus.emit(exited("sess_exec"))
    await flush()
    expect(edits.length).toBe(1)
    expect(edits[0]).toContain("$0.0972")
    expect(edits[0]).toContain("opencode")
  })

  it("neither re-edits nor records when the PR body already carries the marker", async () => {
    const { reg, recorded } = fakeRegistry([execSession(), SUPER])
    const editCalls: number[] = []
    const run: GhRunner = async args => {
      if (args[0] === "api") return { exitCode: 1, stdout: "" }
      if (args[1] === "view") return { exitCode: 0, stdout: `Body.\n\n---\n<sub>${MARKER} — PR</sub>` }
      editCalls.push(1)
      return { exitCode: 0, stdout: "" }
    }
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: async () => PR,
      run,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    expect(editCalls).toHaveLength(0)
    // An already-marked body belongs to whichever session stamped it first —
    // recording it on THIS session would misattribute it (the phantom-PR bug).
    expect(recorded).toHaveLength(0)
  })

  it("never throws out of a handler when gh fails", async () => {
    const { reg, recorded } = fakeRegistry([execSession()])
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: async () => PR,
      run: async () => {
        throw new Error("gh not found")
      },
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    // Swallowed → not marked handled, not recorded, no unhandled rejection.
    expect(recorded).toHaveLength(0)
  })

  it("dispose() detaches the subscriptions", async () => {
    const { reg } = fakeRegistry([execSession()])
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => null)
    const bus = createSessionEventBus()
    const reconciler = createPrProvenanceReconciler({ registry: reg,
      listToolCalls: async () => [], sessionEvents: bus, resolveOpenPr, run: okRun })

    reconciler.dispose()
    bus.emit(turnEnd("sess_exec"))
    bus.emit(exited("sess_exec"))
    await flush()

    expect(resolveOpenPr).not.toHaveBeenCalled()
  })
})

// ─── Lane A: exact attribution from recorded tool calls ─────────────────────
describe("createPrProvenanceReconciler — recorded-tool-call lane", () => {
  const createRecord = (sessionId: string, number: number): ToolCallRecord => ({
    sessionId,
    tool: "bash",
    command: `gh pr create --title t-${number}`,
    isError: false,
    createdPrUrl: `https://github.com/o/r/pull/${number}`,
    createdPrNumber: number,
    ts: "t",
  })

  it("stamps from the session's own record even when the branch no longer resolves (chat back on main)", async () => {
    // The blind spot this lane closes: the session branched, opened the PR,
    // and checked the shared main checkout back out within one turn — so by
    // turn-end the branch resolver answers null. The record still names it.
    const { reg, recorded } = fakeRegistry([execSession(), SUPER])
    const editBodies: string[] = []
    const run: GhRunner = async args => {
      if (args[0] === "api") return { exitCode: 1, stdout: "" }
      if (args[1] === "view") return { exitCode: 0, stdout: "Body." }
      editBodies.push(String(args[4]))
      return { exitCode: 0, stdout: "" }
    }
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      sessionEvents: bus,
      resolveOpenPr: async () => null,
      listToolCalls: async id => (id === "sess_exec" ? [createRecord("sess_exec", 77)] : []),
      run,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    expect(recorded).toEqual([
      { sessionId: "sess_exec", number: 77, url: "https://github.com/o/r/pull/77" },
    ])
    expect(editBodies).toHaveLength(1)
    expect(editBodies[0]).toContain(MARKER)
    expect(editBodies[0]).toContain("`sess_exec`")
  })

  it("attributes each PR to ITS author when two different sessions share one cwd", async () => {
    // Two chat sessions in the same repo-root checkout, each opened its own
    // PR mid-turn. Branch resolution answers null for both (default-branch
    // guard) — the records keep the attributions apart.
    const a = execSession({ id: "sess_a", parentSessionId: undefined })
    const b = execSession({ id: "sess_b", parentSessionId: undefined })
    const { reg, recorded } = fakeRegistry([a, b])
    const editBodies: string[] = []
    const run: GhRunner = async args => {
      if (args[0] === "api") return { exitCode: 1, stdout: "" }
      if (args[1] === "view") return { exitCode: 0, stdout: "Body." }
      editBodies.push(String(args[4]))
      return { exitCode: 0, stdout: "" }
    }
    const records: Record<string, ToolCallRecord[]> = {
      sess_a: [createRecord("sess_a", 101)],
      sess_b: [createRecord("sess_b", 102)],
    }
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      sessionEvents: bus,
      resolveOpenPr: async () => null,
      listToolCalls: async id => records[id] ?? [],
      run,
    })

    bus.emit(turnEnd("sess_b"))
    await flush()
    bus.emit(turnEnd("sess_a"))
    await flush()

    expect(recorded).toEqual([
      { sessionId: "sess_b", number: 102, url: "https://github.com/o/r/pull/102" },
      { sessionId: "sess_a", number: 101, url: "https://github.com/o/r/pull/101" },
    ])
    expect(editBodies).toHaveLength(2)
    expect(editBodies[0]).toContain("`sess_b`")
    expect(editBodies[1]).toContain("`sess_a`")
  })

  it("does not stamp a supervisor by branch when its child shares the cwd (ts#2542)", async () => {
    // The executor's body rewrite dropped the footer; the supervisor's turn
    // ends first and the shared cwd's branch resolves to the PR. Lane B must
    // leave it for the executor instead of crediting the supervisor.
    const sup: ReconcilerSession = { id: "sess_super", kind: "agent-cli", cwd: "/wt", harness: "claude-code" }
    const child = execSession({ id: "sess_exec", parentSessionId: "sess_super", cwd: "/wt" })
    const { reg, recorded } = fakeRegistry([sup, child])
    const run: GhRunner = async args => (args[1] === "view" ? { exitCode: 0, stdout: "Body." } : { exitCode: 0, stdout: "" })
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      sessionEvents: bus,
      resolveOpenPr: async () => PR,
      listToolCalls: async () => [],
      run,
    })
    bus.emit(turnEnd("sess_super"))
    await flush()
    expect(recorded).toEqual([])
    bus.emit(turnEnd("sess_exec"))
    await flush()
    expect(recorded.map(r => r.sessionId)).toEqual(["sess_exec"])
  })

  it("does not let a same-cwd sibling steal a PR another session already stamped via lane B", async () => {
    // sess_a stamps its PR from its record; later sess_b's turn ends while
    // the shared cwd's branch still resolves to sess_a's PR — the shared
    // per-PR dedupe must stop lane B from restamping it as sess_b's.
    const a = execSession({ id: "sess_a", parentSessionId: undefined })
    const b = execSession({ id: "sess_b", parentSessionId: undefined })
    const { reg, recorded } = fakeRegistry([a, b])
    const editBodies: string[] = []
    const run: GhRunner = async args => {
      if (args[0] === "api") return { exitCode: 1, stdout: "" }
      if (args[1] === "view") return { exitCode: 0, stdout: "Body." }
      editBodies.push(String(args[4]))
      return { exitCode: 0, stdout: "" }
    }
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      sessionEvents: bus,
      resolveOpenPr: async () => ({ number: 101, url: "https://github.com/o/r/pull/101" }),
      listToolCalls: async id => (id === "sess_a" ? [createRecord("sess_a", 101)] : []),
      run,
    })

    bus.emit(turnEnd("sess_a"))
    await flush()
    bus.emit(turnEnd("sess_b"))
    await flush()

    expect(recorded).toEqual([
      { sessionId: "sess_a", number: 101, url: "https://github.com/o/r/pull/101" },
    ])
    expect(editBodies).toHaveLength(1)
    expect(editBodies[0]).toContain("`sess_a`")
  })

  it("skips a recorded PR already on the descriptor without touching gh", async () => {
    const { reg, recorded } = fakeRegistry([
      execSession({ openedPrs: [{ url: "https://github.com/o/r/pull/77" }] }),
    ])
    const run = vi.fn<GhRunner>(async () => ({ exitCode: 0, stdout: "" }))
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      sessionEvents: bus,
      resolveOpenPr: async () => null,
      listToolCalls: async () => [createRecord("sess_exec", 77)],
      run,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    expect(run).not.toHaveBeenCalled()
    expect(recorded).toHaveLength(0)
  })

  it("still falls back to branch resolution for a session with no usable records", async () => {
    const { reg, recorded } = fakeRegistry([execSession(), SUPER])
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      sessionEvents: bus,
      resolveOpenPr: async () => PR,
      listToolCalls: async () => [
        { sessionId: "sess_exec", tool: "bash", command: "ls", isError: false, ts: "t" },
      ],
      run: okRun,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    expect(recorded).toEqual([{ sessionId: "sess_exec", number: 42, url: PR.url }])
  })

  it("refreshes a recorded PR's footer with the session's spend once it is known — once", async () => {
    // Stamped mid-turn (no cost), then the session learns its spend.
    const session = execSession({ openedPrs: [{ url: PR.url, number: PR.number }] })
    const { reg } = fakeRegistry([session, SUPER])
    let body = "Body.\n\n---\n<sub>🤖 **" + MARKER + "** — PR · session `sess_exec` · claude-code · host `h` · cwd `/wt`</sub>"
    const edits: string[] = []
    const run: GhRunner = async args => {
      if (args[0] === "api") return { exitCode: 1, stdout: "" }
      if (args[1] === "view") return { exitCode: 0, stdout: body }
      if (args[1] === "edit") {
        body = args[4] as string
        edits.push(body)
      }
      return { exitCode: 0, stdout: "" }
    }
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({ registry: reg,
      listToolCalls: async () => [], sessionEvents: bus, resolveOpenPr: async () => null, run })

    // No cost yet → nothing to refresh.
    bus.emit(turnEnd("sess_exec"))
    await flush()
    expect(edits).toEqual([])

    // Cost learned at turn-end → footer re-rendered exactly once.
    session.costUsd = 0.42
    bus.emit(exited("sess_exec"))
    await flush()
    expect(edits.length).toBe(1)
    const refreshed = edits[0] ?? ""
    expect(refreshed).toContain("$0.4200")
    expect(refreshed.match(new RegExp("<sub>[^\\n]*" + MARKER, "g"))?.length).toBe(1)
    expect(refreshed.startsWith("Body.")).toBe(true)

    // A later turn-end with the same (or higher) cost does not edit again.
    session.costUsd = 0.99
    bus.emit(exited("sess_exec"))
    await flush()
    expect(edits.length).toBe(1)
  })
})

describe("createPrProvenanceReconciler — textual mention lane (C)", () => {
  /** A minimal events.jsonl whose transcript tail carries a user turn and
   *  assistant text deltas mentioning PR urls. */
  const writeTranscript = (lines: string[]): string => {
    const dir = mkdtempSync(join(tmpdir(), "pr-scan-"))
    const path = join(dir, "events.jsonl")
    writeFileSync(path, lines.join("\n") + "\n")
    return path
  }

  const mentionLines = [
    JSON.stringify({ kind: "user-prompt", text: "open a PR" }),
    JSON.stringify({ kind: "text-delta", text: "Working on it." }),
    JSON.stringify({ kind: "turn-end" }),
    JSON.stringify({ kind: "text-delta", text: "Opened " }),
    JSON.stringify({ kind: "text-delta", text: PR.url + "." }),
  ]

  it("records a PR mentioned in assistant output, with adapter output-scan", async () => {
    const session = execSession({ eventsPath: writeTranscript(mentionLines) })
    const { reg, recorded } = fakeRegistry([session, SUPER])
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: vi.fn<OpenPrResolver>(async () => null),
      run: okRun,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()
    expect(recorded).toEqual([{ sessionId: "sess_exec", number: PR.number, url: PR.url }])
    // A mention is not proof of creation: NO footer stamp for it.
    expect(session.openedPrs?.[0]?.url).toBe(PR.url)

    // Second turn-end: dedupes (nothing new recorded).
    bus.emit(turnEnd("sess_exec"))
    await flush()
    expect(recorded.length).toBe(1)
  })

  it("ignores a PR already recorded on the descriptor, and ignores user-turn mentions", async () => {
    // The USER'S turn mentions a PR; the assistant's tail mentions the
    // already-recorded one.
    const lines = [
      JSON.stringify({ kind: "user-prompt", text: "see https://github.com/other/thing/pull/7, open mine" }),
      JSON.stringify({ kind: "text-delta", text: `Opened ${PR.url}` }),
    ]
    const session = execSession({
      eventsPath: writeTranscript(lines),
      openedPrs: [{ url: PR.url, number: PR.number }],
    })
    const { reg, recorded } = fakeRegistry([session, SUPER])
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: async () => null,
      run: okRun,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()
    expect(recorded).toEqual([])
  })

  it("records a comment or checks link as the canonical PR url, once", async () => {
    // A session pasting `…/pull/N#issuecomment-…` or `…/pull/N/checks`
    // talks about PR N; recording those raw made one PR several rows.
    const lines = [
      JSON.stringify({ kind: "text-delta", text: `Replied on ${PR.url}#issuecomment-7888057352 and see ${PR.url}/checks` }),
    ]
    const session = execSession({ eventsPath: writeTranscript(lines) })
    const { reg, recorded } = fakeRegistry([session, SUPER])
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: async () => null,
      run: okRun,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()
    expect(recorded).toEqual([{ sessionId: "sess_exec", number: PR.number, url: PR.url }])
  })

  it("treats a variant link as already recorded when the descriptor holds the canonical url", async () => {
    const lines = [JSON.stringify({ kind: "text-delta", text: `Done: ${PR.url}#issuecomment-1` })]
    const session = execSession({
      eventsPath: writeTranscript(lines),
      openedPrs: [{ url: PR.url, number: PR.number }],
    })
    const { reg, recorded } = fakeRegistry([session, SUPER])
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: async () => null,
      run: okRun,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()
    expect(recorded).toEqual([])
  })

  it("skips lane C entirely when the descriptor has no eventsPath", async () => {
    const session = execSession()
    const { reg, recorded } = fakeRegistry([session, SUPER])
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: vi.fn<OpenPrResolver>(async () => null),
    })
    expect(() => bus.emit(turnEnd("sess_exec"))).not.toThrow()
    await flush()
    expect(recorded).toEqual([])
  })
})

describe("createPrProvenanceReconciler — sandboxed sessions", () => {
  // Observed 2026-10-18: PRs opened from e2b boxes (heads wt/computer-adapter,
  // …) never got a sentinel. The session's cwd is a box path, so the branch
  // lookup found no checkout and every `gh` call ran in a directory that does
  // not exist on the host — the PR was never recorded, so auto-link never
  // fired.
  const boxSession = (over: Partial<ReconcilerSession> = {}): ReconcilerSession =>
    execSession({
      cwd: "/home/user/workspace/ts",
      remote: true,
      workspaceSlug: "ts",
      sandboxDeliveryTarget: { branch: "wt/computer-adapter" },
      ...over,
    })

  it("resolves the PR for the box's work branch against the workspace's host checkout", async () => {
    const { reg, recorded } = fakeRegistry([boxSession(), SUPER])
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => PR)
    const ghCwds: string[] = []
    const run: GhRunner = async (args, cwd) => {
      ghCwds.push(cwd)
      if (args.includes("commits")) return { exitCode: 0, stdout: "wip\n\nAgentproto-Session: sess_exec" }
      return okRun(args, cwd)
    }
    const localRepoCwdFor = vi.fn(async (s: ReconcilerSession) => (s.workspaceSlug === "ts" ? "/host/ts" : undefined))
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr,
      run,
      localRepoCwdFor,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    expect(resolveOpenPr).toHaveBeenCalledWith("/host/ts", { branch: "wt/computer-adapter" })
    expect(recorded).toEqual([{ sessionId: "sess_exec", number: 42, url: PR.url }])
    expect(ghCwds.length).toBeGreaterThan(0)
    expect(ghCwds.every(c => c === "/host/ts")).toBe(true)
  })

  it("does not stamp a sandboxed session that only checked out the PR branch (reviewer, #2447)", async () => {
    const { reg, recorded } = fakeRegistry([boxSession(), SUPER])
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => PR)
    const edits: string[] = []
    const run: GhRunner = async (args, cwd) => {
      if (args[1] === "edit") edits.push(args[4] as string)
      if (args.includes("commits")) return { exitCode: 0, stdout: "fix\n\nAgentproto-Session: sess_other" }
      return okRun(args, cwd)
    }
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr,
      run,
      localRepoCwdFor: async () => "/host/ts",
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    expect(resolveOpenPr).toHaveBeenCalled()
    expect(edits).toEqual([])
    expect(recorded).toEqual([])
  })

  it("without a host checkout, skips the branch lane but still records an exact (tool-call) PR", async () => {
    const { reg, recorded } = fakeRegistry([boxSession({ workspaceSlug: undefined }), SUPER])
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => PR)
    const ghCwds: string[] = []
    const run: GhRunner = async (args, cwd) => {
      ghCwds.push(cwd)
      return okRun(args, cwd)
    }
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [
        {
          sessionId: "sess_exec",
          tool: "bash",
          command: "gh pr create --title t",
          isError: false,
          createdPrUrl: PR.url,
          createdPrNumber: PR.number,
          ts: "t",
        },
      ],
      sessionEvents: bus,
      resolveOpenPr,
      run,
      localRepoCwdFor: async () => undefined,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    expect(resolveOpenPr).not.toHaveBeenCalled()
    expect(recorded).toEqual([{ sessionId: "sess_exec", number: 42, url: PR.url }])
    expect(ghCwds).not.toContain("/home/user/workspace/ts")
  })

  it("leaves a local session's lookup unchanged (cwd only, no branch override)", async () => {
    const { reg } = fakeRegistry([execSession(), SUPER])
    const resolveOpenPr = vi.fn<OpenPrResolver>(async () => null)
    const localRepoCwdFor = vi.fn(async () => "/host/ts")
    const bus = createSessionEventBus()
    createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr,
      run: okRun,
      localRepoCwdFor,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()

    expect(resolveOpenPr).toHaveBeenCalledWith("/wt")
    expect(localRepoCwdFor).not.toHaveBeenCalled()
  })
})

describe("createPrProvenanceReconciler : the checkpoint namespace", () => {
  it("reads the checkpoint under the daemon's global refPrefix", async () => {
    const { reg } = fakeRegistry([execSession()])
    const calls: Array<readonly string[]> = []
    const run: GhRunner = async args => {
      calls.push(args)
      if (args[0] === "api") return { exitCode: 0, stdout: "cp\n\nAgentproto-Session: sess_box_gone\n" }
      if (args[1] === "view" && args.includes("headRefName")) return { exitCode: 0, stdout: "wt/box-work\n" }
      if (args[1] === "view" && args.includes("commits")) return { exitCode: 0, stdout: "work\n" }
      if (args[1] === "view") return { exitCode: 0, stdout: "Body." }
      return { exitCode: 0, stdout: "" }
    }
    const bus = createSessionEventBus()
    const reconciler = createPrProvenanceReconciler({
      registry: reg,
      sessionEvents: bus,
      resolveOpenPr: async () => PR,
      run,
      checkpointRefPrefix: "global/cp/",
    })
    try {
      bus.emit(turnEnd("sess_exec"))
      await flush()
      await flush()
      expect(calls.some(c => c[0] === "api" && String(c[1]).endsWith("global/cp/wt/box-work"))).toBe(true)
    } finally {
      reconciler.dispose()
    }
  })

  it("prefers the session's own per-spawn override over the global default", async () => {
    const { reg } = fakeRegistry([
      execSession({ sandboxCheckpointOverride: { refPrefix: "custom/" } }),
    ])
    const calls: Array<readonly string[]> = []
    const run: GhRunner = async args => {
      calls.push(args)
      if (args[0] === "api") return { exitCode: 0, stdout: "cp\n\nAgentproto-Session: sess_box_gone\n" }
      if (args[1] === "view" && args.includes("headRefName")) return { exitCode: 0, stdout: "wt/box-work\n" }
      if (args[1] === "view" && args.includes("commits")) return { exitCode: 0, stdout: "work\n" }
      if (args[1] === "view") return { exitCode: 0, stdout: "Body." }
      return { exitCode: 0, stdout: "" }
    }
    const bus = createSessionEventBus()
    const reconciler = createPrProvenanceReconciler({
      registry: reg,
      sessionEvents: bus,
      resolveOpenPr: async () => PR,
      run,
      checkpointRefPrefix: "global/cp/",
    })
    try {
      bus.emit(turnEnd("sess_exec"))
      await flush()
      await flush()
      expect(calls.some(c => c[0] === "api" && String(c[1]).endsWith("custom/wt/box-work"))).toBe(true)
      expect(calls.some(c => c[0] === "api" && String(c[1]).includes("global/cp/"))).toBe(false)
    } finally {
      reconciler.dispose()
    }
  })
})

// ─── Footer body-state: rewrites, opt-out, deliberate removal, restart ──────

/**
 * A registry that mirrors the REAL one's `openedPrs` + `recordPrFooterState`
 * bookkeeping (the shared `fakeRegistry` above ignores footer state, which is
 * what keeps the older tests on the legacy "recorded once, never re-checked"
 * path). New behaviour needs the state to round-trip across turn-ends and
 * across a fresh reconciler.
 */
function footerStateRegistry(sessions: ReconcilerSession[]): {
  reg: ReconcilerRegistry
  recorded: Array<{ sessionId: string; number: number; url: string }>
} {
  const recorded: Array<{ sessionId: string; number: number; url: string }> = []
  const reg: ReconcilerRegistry = {
    get: id => sessions.find(s => s.id === id),
    list: () => sessions,
    recordOpenedPr: (sessionId, input) => {
      recorded.push({ sessionId, number: input.number, url: input.url })
      const s = sessions.find(x => x.id === sessionId)
      if (!s) return undefined
      const existing = s.openedPrs ?? []
      if (!existing.some(pr => pr.url === input.url)) {
        s.openedPrs = [...existing, { url: input.url, number: input.number }]
      }
      return undefined
    },
    recordPrFooterState: (sessionId, url, state) => {
      const s = sessions.find(x => x.id === sessionId)
      if (!s) return undefined
      const existing = s.openedPrs ?? []
      const index = existing.findIndex(pr => pr.url === url)
      if (index === -1) return undefined
      const next = { ...existing[index]! }
      if (state.stampedAt !== undefined) next.footerStampedAt = state.stampedAt
      if (state.bodyHash !== undefined) next.footerBodyHash = state.bodyHash
      if (state.removals !== undefined) next.footerRemovals = state.removals
      if (state.disabled !== undefined) next.footerDisabled = state.disabled
      s.openedPrs = existing.map((pr, i) => (i === index ? next : pr))
      return undefined
    },
  }
  return { reg, recorded }
}

/** A `gh` that serves, and edits, one mutable PR body. */
function bodyMachine(initial: string): {
  run: GhRunner
  getBody: () => string
  setBody: (body: string) => void
  edits: string[]
} {
  let body = initial
  const edits: string[] = []
  const run: GhRunner = async args => {
    if (args[0] === "api") return { exitCode: 1, stdout: "" }
    if (args[1] === "view" && args.includes("headRefName")) return { exitCode: 0, stdout: "wt/x\n" }
    if (args[1] === "view" && args.includes("commits")) return { exitCode: 0, stdout: "" }
    if (args[1] === "view") return { exitCode: 0, stdout: body }
    if (args[1] === "edit") {
      body = (args[args.indexOf("--body") + 1] as string) ?? ""
      edits.push(body)
    }
    return { exitCode: 0, stdout: "" }
  }
  return { run, getBody: () => body, setBody: b => (body = b), edits }
}

describe("createPrProvenanceReconciler : footer survives an agent rewrite", () => {
  it("re-stamps a footerless body a rewrite produced, exactly once per edit, then stays quiet", async () => {
    const session = execSession()
    const { reg } = footerStateRegistry([session, SUPER])
    const gh = bodyMachine("Body v1.")
    const bus = createSessionEventBus()
    const reconciler = createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: async () => PR,
      run: gh.run,
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()
    await flush()
    expect(gh.edits).toHaveLength(1)
    expect(gh.getBody()).toContain(MARKER)

    // The agent rewrites the body from its own text, dropping the footer.
    gh.setBody("Body v2 with the agent's new text.")
    bus.emit(exited("sess_exec"))
    await flush()
    await flush()
    expect(gh.edits).toHaveLength(2)
    expect(gh.edits[1]).toContain("Body v2 with the agent's new text.")
    expect(gh.edits[1]).toContain(MARKER)

    // Unchanged body: no further edit on later turn-ends.
    bus.emit(exited("sess_exec"))
    await flush()
    await flush()
    bus.emit(exited("sess_exec"))
    await flush()
    await flush()
    expect(gh.edits).toHaveLength(2)

    reconciler.dispose()
  })

  it("never touches a repo listed in defaults.prProvenance.footer.skipRepos, matching it case-insensitively", async () => {
    const { reg, recorded } = footerStateRegistry([execSession(), SUPER])
    const gh = bodyMachine("Body v1.")
    const bus = createSessionEventBus()
    const reconciler = createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: async () => PR,
      run: gh.run,
      skipFooterRepos: () => ["O/R"],
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()
    await flush()

    expect(gh.edits).toHaveLength(0)
    expect(recorded).toHaveLength(0)
    reconciler.dispose()
  })

  it("stops stamping after the footer is deliberately removed twice with no body change", async () => {
    const session = execSession()
    const { reg } = footerStateRegistry([session, SUPER])
    const gh = bodyMachine("Body v1.")
    const logs: string[] = []
    const bus = createSessionEventBus()
    const reconciler = createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus,
      resolveOpenPr: async () => PR,
      run: gh.run,
      log: line => logs.push(line),
    })

    bus.emit(turnEnd("sess_exec"))
    await flush()
    await flush()
    expect(gh.edits).toHaveLength(1)

    // Remove only the footer: the body is otherwise identical to the stamp.
    gh.setBody("Body v1.")
    bus.emit(exited("sess_exec"))
    await flush()
    await flush()
    expect(gh.edits).toHaveLength(1)

    bus.emit(exited("sess_exec"))
    await flush()
    await flush()
    expect(gh.edits).toHaveLength(1)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain(PR.url)

    // Permanently disabled: even a later genuine rewrite does not re-stamp.
    gh.setBody("Body v3 rewrite.")
    bus.emit(exited("sess_exec"))
    await flush()
    await flush()
    expect(gh.edits).toHaveLength(1)

    reconciler.dispose()
  })

  it("keeps the same behaviour across a daemon restart (fresh reconciler, same openedPrs)", async () => {
    const session = execSession()
    const { reg } = footerStateRegistry([session, SUPER])
    const gh = bodyMachine("Body v1.")
    const bus1 = createSessionEventBus()
    const first = createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus1,
      resolveOpenPr: async () => PR,
      run: gh.run,
    })
    bus1.emit(turnEnd("sess_exec"))
    await flush()
    await flush()
    expect(gh.edits).toHaveLength(1)
    first.dispose()

    // A fresh reconciler has NO in-memory state; the descriptor's openedPrs
    // (footer body hash) is what remembers the stamp.
    gh.setBody("Body v2 after restart.")
    const bus2 = createSessionEventBus()
    const second = createPrProvenanceReconciler({
      registry: reg,
      listToolCalls: async () => [],
      sessionEvents: bus2,
      resolveOpenPr: async () => PR,
      run: gh.run,
    })
    bus2.emit(turnEnd("sess_exec"))
    await flush()
    await flush()
    expect(gh.edits).toHaveLength(2)
    expect(gh.edits[1]).toContain("Body v2 after restart.")

    bus2.emit(turnEnd("sess_exec"))
    await flush()
    await flush()
    expect(gh.edits).toHaveLength(2)
    second.dispose()
  })
})
