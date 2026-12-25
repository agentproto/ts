/**
 * The runtime side of the clerk's board arm, against the REAL task ledger:
 * the ledger satisfies the package's `BoardClerkLedger`, a replayed pass
 * leaves one row per item, and a ledger that is missing or a session without
 * a transcript yields a report, not an exception.
 */

import { describe, expect, it } from "vitest"

import { CLERK_HOOK_DEFAULTS, type ClerkHookConfig } from "@agentproto/clerk"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createTaskLedger, type TaskLedgerSessionSlice } from "../../orchestration/task-ledger.js"
import type { SessionDescriptor } from "../../sessions/types.js"
import { createBoardClerkRunner } from "../clerk-board-runner.js"

const config: ClerkHookConfig = { ...CLERK_HOOK_DEFAULTS, enabled: true, run: { board: {} } }
const TURNS = [
  { role: "assistant" as const, text: "Je m'engage à envoyer le rapport vendredi. La livraison est bloquée par le budget." },
]

function setup() {
  const slices: Record<string, TaskLedgerSessionSlice> = { pm: { status: "running", workspaceSlug: "w" } }
  const ledger = createTaskLedger({
    registry: { get: id => slices[id] },
    sessionEvents: createSessionEventBus(),
    supervisor: { attach: () => { throw new Error("unused") }, getStatus: () => undefined, onSettle: () => () => {} },
    gateRunner: async () => ({ passed: false, error: "unused" }),
  })
  const sessions = { get: (id: string) => (id === "pm" ? ({ id, eventsPath: "/x/events.jsonl" } as SessionDescriptor) : undefined) }
  return { ledger, sessions }
}

const input = (sessionId: string) => ({ sessionId, session: { id: sessionId, kind: "agent-cli" }, config })

describe("createBoardClerkRunner", () => {
  it("writes the turn's items to the session's board through the real ledger", () => {
    const { ledger, sessions } = setup()
    const run = createBoardClerkRunner({ sessions, ledger: () => ledger, readTurns: () => TURNS })
    const result = run(input("pm"))
    expect(result.created).toBe(2)
    expect(result.errors).toEqual([])
    const rows = ledger.list({ boardId: result.boardId, includeClosed: true }, { kind: "session", sessionId: "pm" })
    expect(rows.map(r => r.title).sort()).toEqual([
      "[blocker] La livraison est bloquée par le budget.",
      "[promise] Je m'engage à envoyer le rapport vendredi.",
    ])
  })

  it("a replay of the same pass leaves one row per item", () => {
    const { ledger, sessions } = setup()
    const run = createBoardClerkRunner({ sessions, ledger: () => ledger, readTurns: () => TURNS })
    const first = run(input("pm"))
    const replay = run(input("pm"))
    expect(replay.created).toBe(0)
    expect(replay.errors).toEqual([])
    expect(ledger.list({ boardId: first.boardId, includeClosed: true }, { kind: "session", sessionId: "pm" })).toHaveLength(2)
  })

  it("reports, never throws, when the ledger is missing or the session has no transcript", () => {
    const { ledger, sessions } = setup()
    expect(createBoardClerkRunner({ sessions, ledger: () => undefined })(input("pm")).errors).toHaveLength(1)
    const result = createBoardClerkRunner({ sessions, ledger: () => ledger })(input("ghost"))
    expect(result.created).toBe(0)
    expect(result.errors[0]).toMatch(/no transcript/)
  })

  it("logs the error count and the first error, never the agent's sentences", () => {
    const { ledger, sessions } = setup()
    const lines: string[] = []
    const failing = { ...ledger, create: () => { throw new Error("ledger offline") } } as unknown as typeof ledger
    const run = createBoardClerkRunner({ sessions, ledger: () => failing, readTurns: () => TURNS, log: l => lines.push(l) })
    const result = run(input("pm"))
    expect(result.created).toBe(0)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain("2 error(s)")
    expect(lines[0]).toContain("create: ledger offline")
    expect(lines[0]).not.toContain("rapport")
    expect(lines[0]).not.toContain("budget")
  })

  it("logs nothing for a clean pass", () => {
    const { ledger, sessions } = setup()
    const lines: string[] = []
    createBoardClerkRunner({ sessions, ledger: () => ledger, readTurns: () => TURNS, log: l => lines.push(l) })(input("pm"))
    expect(lines).toEqual([])
  })
})
