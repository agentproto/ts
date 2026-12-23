/**
 * follow-triage — the deterministic pre-wake triage of session-follow events.
 *
 * Covered here:
 *  - each rule in isolation (task-changed by the follower, operator exit,
 *    cron exit, idle retirement after a turn-end the follower already got,
 *    reported turn-end, empty turn-end superseded by a new turn, PR opened by
 *    one of the follower's own live sessions),
 *  - the always-wake invariants (awaiting-input, crashed, a turn-end with a
 *    question),
 *  - the silent digest (every event fyi/drop ⇒ the inbox, never a wake),
 *  - the mixed digest (only the `wake` events + a count of the info ones),
 *  - the classifier hook: its verdict, and its timeout falling back to the
 *    rules,
 *  - triage being OFF by default (the legacy digest, unchanged).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createSessionEventBus, type SessionEventBus } from "../sessions/event-bus.js"
import type { SessionMessage } from "../messaging/session-message.js"
import { createSessionFollowStore, type SessionFollowInput } from "../orchestration/session-follow-store.js"
import { wireSessionFollow, type SessionFollowHandle } from "../orchestration/session-follow.js"
import { followTriageSchema, upsertSessionFollow } from "../orchestration/session-follow-tools.js"
import type { SessionDescriptor } from "../sessions/sessions.js"
import {
  classifyFollowEvent,
  defaultFollowTriageConfig,
  resolveFollowTriageConfig,
  DEFAULT_FOLLOW_TRIAGE_RULES,
  type TriageFacts,
} from "../orchestration/follow-triage.js"

type Desc = Partial<SessionDescriptor> & { id: string }

const T0 = "2026-10-05T00:00:00.000Z"
const at = (offsetMs: number): string => new Date(Date.parse(T0) + offsetMs).toISOString()

function stubRegistry(initial: Desc[]) {
  const sessions = new Map<string, Desc>(initial.map(d => [d.id, d]))
  const sent: SessionMessage[] = []
  const sendMessage = vi.fn(async (msg: SessionMessage) => {
    sent.push(msg)
    return { messageId: msg.id, delivered: { via: "turn" }, queued: false, urgencyApplied: msg.urgency }
  })
  return {
    sessions,
    sent,
    registry: {
      get: (id: string) => sessions.get(id) as SessionDescriptor | undefined,
      peek: (id: string) => sessions.get(id) as SessionDescriptor | undefined,
      sendMessage: sendMessage as unknown as (
        msg: SessionMessage,
        opts?: { source?: string; origin?: string },
      ) => Promise<unknown>,
    },
  }
}

const running = (id: string, extra: Partial<SessionDescriptor> = {}): Desc => ({
  id,
  status: "running",
  cwd: "/work/proj",
  ...extra,
})

describe("follow-triage", () => {
  let bus: SessionEventBus
  let handle: SessionFollowHandle | undefined
  let tmp: string

  beforeEach(() => {
    bus = createSessionEventBus()
    tmp = mkdtempSync(join(tmpdir(), "follow-triage-"))
  })
  afterEach(() => {
    handle?.dispose()
    handle = undefined
    rmSync(tmp, { recursive: true, force: true })
  })

  function setup(
    descs: Desc[],
    follow: Partial<SessionFollowInput> & Pick<SessionFollowInput, "selector">,
    extra: Partial<Parameters<typeof wireSessionFollow>[0]> = {},
  ) {
    const reg = stubRegistry(descs)
    const store = createSessionFollowStore({ persist: false, nowMs: () => Date.parse(T0) })
    store.upsert({ batchMs: 0, follower: "chief", ...follow })
    handle = wireSessionFollow({
      registry: reg.registry,
      sessionEvents: bus,
      store,
      readLastOutput: () => undefined,
      parkedPath: join(tmp, "parked.jsonl"),
      ledgerPath: join(tmp, "delivery-ledger.jsonl"),
      log: () => {},
      now: () => Date.parse(T0),
      ...extra,
    })
    return { ...reg, store }
  }

  const turnEnd = (sessionId: string, extra: Record<string, unknown> = {}): void => {
    bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: T0, ...extra } as never)
  }

  const exited = (sessionId: string, extra: Record<string, unknown> = {}): void => {
    bus.emit({ type: "session:exited", sessionId, status: "exited", ts: T0, ...extra } as never)
  }

  const taskChanged = (sessionId: string, boardId: string, taskId: string): void => {
    bus.emit({
      type: "task:changed",
      taskId,
      boardId,
      change: "status",
      status: "in_progress",
      rev: 2,
      sessionId,
      ts: T0,
    } as never)
  }

  const prActivity = (sessionId: string, id: string, state: string): void => {
    bus.emit({
      type: "activity:changed",
      activity: {
        kind: "pr",
        id,
        sessionId,
        state,
        title: `PR ${id}`,
        sourceRef: `pr:${id}`,
        source: "session",
        startedAt: T0,
      },
      ts: T0,
    } as never)
  }

  // ── The pure rule engine ────────────────────────────────────────────

  describe("rules", () => {
    const base = { follower: "chief", sessionId: "w", ts: T0, event: "turn-end" } as const

    it("drops a task change the follower made itself", () => {
      const res = classifyFollowEvent(
        { ...base, event: "task-changed", sessionId: "chief" },
        DEFAULT_FOLLOW_TRIAGE_RULES,
      )
      expect(res).toEqual({ decision: "drop", rule: "own-task-changed" })
    })

    it("fyi's an exit the operator (or the follower) asked for", () => {
      for (const reason of ["operator-stopped", "operator-completed"]) {
        const res = classifyFollowEvent(
          { ...base, event: "exited", reason },
          DEFAULT_FOLLOW_TRIAGE_RULES,
        )
        expect(res).toEqual({ decision: "fyi", rule: "operator-exit" })
      }
    })

    it("drops a cron exit whose run finished OK", () => {
      const res = classifyFollowEvent({ ...base, event: "exited", sessionId: "cron-1" }, DEFAULT_FOLLOW_TRIAGE_RULES, {
        cronOk: id => (id === "cron-1" ? true : undefined),
      })
      expect(res).toEqual({ decision: "drop", rule: "cron-ok" })
    })

    it("fyi's an idle retirement after a turn-end the follower already got", () => {
      for (const reason of ["idle-reaped", "guard-reaped"]) {
        const res = classifyFollowEvent({ ...base, event: "exited", reason }, DEFAULT_FOLLOW_TRIAGE_RULES, {
          toldLastTurn: () => true,
        })
        expect(res).toEqual({ decision: "fyi", rule: "exit-after-turn-end" })
      }
    })

    it("keeps waking on an exit that is not an idle retirement, whatever the follower was told", () => {
      const told: TriageFacts = { toldLastTurn: () => true }
      const clean = classifyFollowEvent({ ...base, event: "exited", reason: "idle-reaped" }, DEFAULT_FOLLOW_TRIAGE_RULES, told)
      expect(clean.rule).toBe("exit-after-turn-end")
      const stillWaking = [
        undefined,
        "not-a-known-reason",
        "crashed",
        "provider-limit",
        "cost-cap-exceeded",
        "context-hard-stop",
        "sandbox_gone",
        "sandbox-expired",
        "steward-completed",
        "steward-abandoned",
        "daemon-restart",
        "restarted",
        "parent-exited",
        "policy-cleanup",
        "forgotten",
      ]
      for (const reason of stillWaking) {
        const res = classifyFollowEvent(
          { ...base, event: "exited", ...(reason ? { reason } : {}) },
          DEFAULT_FOLLOW_TRIAGE_RULES,
          told,
        )
        expect(res, String(reason)).toEqual({ decision: "wake", rule: "default" })
      }
      // The floor is untouched: a crash stays an always-wake event.
      expect(
        classifyFollowEvent({ ...base, event: "crashed", reason: "idle-reaped" }, DEFAULT_FOLLOW_TRIAGE_RULES, told),
      ).toEqual({ decision: "wake", rule: "always-wake" })
    })

    it("needs the told-last-turn fact: unknown or false keeps the wake", () => {
      const ev = { ...base, event: "exited", reason: "idle-reaped" } as const
      expect(classifyFollowEvent(ev, DEFAULT_FOLLOW_TRIAGE_RULES, { toldLastTurn: () => true }).decision).toBe("fyi")
      expect(classifyFollowEvent(ev, DEFAULT_FOLLOW_TRIAGE_RULES, { toldLastTurn: () => false })).toEqual({
        decision: "wake",
        rule: "default",
      })
      expect(classifyFollowEvent(ev, DEFAULT_FOLLOW_TRIAGE_RULES)).toEqual({ decision: "wake", rule: "default" })
    })

    it("lets operator-exit and cron-ok keep their verdicts over exit-after-turn-end", () => {
      const told: TriageFacts = { toldLastTurn: () => true }
      expect(DEFAULT_FOLLOW_TRIAGE_RULES.exitAfterTurnEnd).toBe(true)
      for (const reason of ["operator-stopped", "operator-completed"]) {
        expect(
          classifyFollowEvent({ ...base, event: "exited", reason }, DEFAULT_FOLLOW_TRIAGE_RULES, told),
        ).toEqual({ decision: "fyi", rule: "operator-exit" })
      }
      expect(
        classifyFollowEvent({ ...base, event: "exited", reason: "idle-reaped" }, DEFAULT_FOLLOW_TRIAGE_RULES, {
          ...told,
          cronOk: () => true,
        }),
      ).toEqual({ decision: "drop", rule: "cron-ok" })
    })

    it("restores the wake when exit-after-turn-end is switched off", () => {
      const ev = { ...base, event: "exited", reason: "idle-reaped" } as const
      const told: TriageFacts = { toldLastTurn: () => true }
      expect(classifyFollowEvent(ev, DEFAULT_FOLLOW_TRIAGE_RULES, told).rule).toBe("exit-after-turn-end")
      expect(classifyFollowEvent(ev, { ...DEFAULT_FOLLOW_TRIAGE_RULES, exitAfterTurnEnd: false }, told)).toEqual({
        decision: "wake",
        rule: "default",
      })
    })

    it("drops the turn-end of a session that just reported up", () => {
      const res = classifyFollowEvent({ ...base, event: "turn-end" }, DEFAULT_FOLLOW_TRIAGE_RULES, {
        reportedRecently: () => true,
      })
      expect(res).toEqual({ decision: "drop", rule: "reported-turn-end" })
    })

    it("fyi's an empty/cancelled turn-end a new turn superseded", () => {
      for (const extra of [{ empty: true }, { reason: "cancelled" }]) {
        const res = classifyFollowEvent({ ...base, event: "turn-end", ...extra }, DEFAULT_FOLLOW_TRIAGE_RULES, {
          supersededByNewTurn: () => true,
        })
        expect(res).toEqual({ decision: "fyi", rule: "empty-turn-end" })
      }
    })

    it("fyi's a PR opened by one of the follower's own live sessions", () => {
      const res = classifyFollowEvent({ ...base, event: "pr-opened", sessionId: "worker" }, DEFAULT_FOLLOW_TRIAGE_RULES, {
        isFollowerSession: () => true,
      })
      expect(res).toEqual({ decision: "fyi", rule: "own-pr" })
    })

    it("always wakes on awaiting-input, a crash, and a turn-end with a question", () => {
      const facts: TriageFacts = {
        reportedRecently: () => true,
        isFollowerSession: () => true,
        supersededByNewTurn: () => true,
        cronOk: () => true,
      }
      const cases = [
        { ...base, event: "awaiting-input" as const },
        { ...base, event: "crashed" as const },
        { ...base, event: "turn-end" as const, awaitingInput: true },
      ]
      for (const ev of cases) {
        expect(classifyFollowEvent(ev, DEFAULT_FOLLOW_TRIAGE_RULES, facts)).toEqual({
          decision: "wake",
          rule: "always-wake",
        })
      }
    })

    it("wakes by default, and a disabled rule never fires", () => {
      expect(classifyFollowEvent({ ...base }, DEFAULT_FOLLOW_TRIAGE_RULES)).toEqual({
        decision: "wake",
        rule: "default",
      })
      const off = { ...DEFAULT_FOLLOW_TRIAGE_RULES, ownTaskChanges: false }
      expect(
        classifyFollowEvent({ ...base, event: "task-changed", sessionId: "chief" }, off),
      ).toEqual({ decision: "wake", rule: "default" })
    })
  })

  // ── The engine ──────────────────────────────────────────────────────

  describe("digests", () => {
    it("is OFF by default — the digest keeps every event and wakes", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
      })
      exited("w", { reason: "operator-stopped" })
      turnEnd("w")
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
      expect(sent[0]!.text).toContain("(w)")
      // Two events, no triage: nothing was filtered.
      expect(sent[0]!.text).toContain("2 events")
    })

    it("routes a fully informational digest to the inbox instead of waking", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
        triage: { enabled: true },
      })
      exited("w", { reason: "operator-stopped" })
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("fyi")
      expect(sent[0]!.text).toContain("for your information only")
    })

    it("keeps only the waking events and counts the informational ones", async () => {
      const { sent } = setup([running("chief"), running("a"), running("b")], {
        selector: { sessionIds: ["a", "b"] },
        triage: { enabled: true },
      })
      exited("b", { reason: "operator-stopped" }) // fyi
      turnEnd("a") // wake
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
      expect(sent[0]!.text).toContain("(a)")
      expect(sent[0]!.text).not.toContain("(b)")
      expect(sent[0]!.text).toContain("1 other event(s) in info")
    })

    it("delivers nothing when every event is dropped", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
        triage: { enabled: true },
      })
      turnEnd("w")
      bus.emit({
        type: "session:message",
        sessionId: "chief",
        messageId: "msg_1",
        fromSessionId: "w",
        relation: "child",
        kind: "report",
        urgency: "next-turn",
        ts: at(-5_000),
      } as never)
      turnEnd("w")
      await handle!.flush()
      expect(sent).toHaveLength(0)
    })

    it("drops the turn-end of a session that reported up to the follower", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
        triage: { enabled: true },
      })
      bus.emit({
        type: "session:message",
        sessionId: "chief",
        messageId: "msg_1",
        fromSessionId: "w",
        relation: "child",
        kind: "report",
        urgency: "next-turn",
        ts: at(-5_000),
      } as never)
      turnEnd("w", { ts: at(0) })
      await handle!.flush()
      expect(sent).toHaveLength(0)
    })

    it("fyi's the PR one of the follower's own live sessions opened", async () => {
      const { sent } = setup(
        [running("chief"), running("worker", { parentSessionId: "chief" })],
        {
          selector: { sessionIds: ["worker"] },
          excludeFollowerChildren: false,
          triage: { enabled: true },
        },
      )
      prActivity("worker", "pr-1", "pending")
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("fyi")
    })

    it("still wakes on a session awaiting input", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
        triage: { enabled: true },
      })
      bus.emit({
        type: "session:awaiting-input",
        sessionId: "w",
        ts: T0,
        question: { text: "which one?", source: "structured" },
      } as never)
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
    })

    it("drops the follower's own task change", async () => {
      const { sent } = setup([running("chief")], {
        selector: { boardId: "board-1" },
        triage: { enabled: true },
      })
      taskChanged("chief", "board-1", "t1")
      await handle!.flush()
      expect(sent).toHaveLength(0)
    })

    it("fails open and delivers the whole digest when triage throws", async () => {
      const logs: string[] = []
      const { sent } = setup(
        [running("chief"), running("w"), running("x")],
        { selector: { sessionIds: ["w", "x"] }, triage: { enabled: true } },
        {
          triageFacts: {
            reportedRecently: () => {
              throw new Error("boom")
            },
          },
          log: line => logs.push(line),
        },
      )
      bus.emit({
        type: "session:awaiting-input",
        sessionId: "w",
        ts: T0,
        question: { text: "which one?", source: "structured" },
      } as never)
      turnEnd("x")
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.text).toContain("(w) awaiting-input")
      expect(sent[0]!.text).toContain("(x) turn-end")
      expect(sent[0]!.urgency).toBe("next-turn")
      expect(logs.some(line => line.startsWith("[session-follow] triage failed for chief:"))).toBe(true)
      expect(logs.join("\n")).not.toContain("which one?")
    })

    it("identifies every ledger line with eventTs and the digest messageId", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
        triage: { enabled: true },
        untilExit: false,
      })
      exited("w", { ts: at(1_000), reason: "operator-stopped" })
      turnEnd("w", { ts: at(2_000) })
      await handle!.flush()
      const first = readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(l => JSON.parse(l) as Record<string, unknown>)
      expect(first).toHaveLength(2)
      expect(first[0]).toMatchObject({
        producer: "follow",
        type: "exited",
        eventTs: at(1_000),
        outcome: "dropped",
        level: 1,
      })
      expect(first[0]).not.toHaveProperty("messageId")
      expect(first[1]).toMatchObject({
        producer: "follow",
        type: "turn-end",
        eventTs: at(2_000),
        outcome: "delivered",
        level: 2,
        messageId: expect.any(String),
      })

      exited("w", { ts: at(3_000), reason: "operator-stopped" })
      await handle!.flush()
      const second = readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8")
        .trim()
        .split("\n")
        .slice(first.length)
        .map(l => JSON.parse(l) as Record<string, unknown>)
      expect(second).toHaveLength(1)
      expect(second[0]).toMatchObject({
        producer: "follow",
        type: "exited",
        eventTs: at(3_000),
        outcome: "delivered",
        messageId: expect.any(String),
      })
      expect(second[0]!.messageId).not.toBe(first[1]!.messageId)

      for (const line of [...first, ...second]) {
        expect(line).not.toHaveProperty("detail")
        expect(line).not.toHaveProperty("text")
      }
      expect(sent).toHaveLength(2)
    })

    it("writes each line only after the digest sendMessage resolves", async () => {
      const { sent, registry } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
        triage: { enabled: true },
      })
      let resolveSend!: (value: unknown) => void
      const gate = new Promise<unknown>(resolve => {
        resolveSend = resolve
      })
      registry.sendMessage = (async (msg: SessionMessage) => {
        sent.push(msg)
        return gate
      }) as typeof registry.sendMessage

      turnEnd("w")
      const flush = handle!.flush()
      await vi.waitFor(() => expect(sent).toHaveLength(1))
      expect(existsSync(join(tmp, "delivery-ledger.jsonl"))).toBe(false)

      resolveSend({
        messageId: sent[0]!.id,
        delivered: { via: "turn" },
        queued: false,
        urgencyApplied: "next-turn",
      })
      await flush

      const lines = readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8").trim().split("\n")
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0]!)).toMatchObject({
        producer: "follow",
        eventId: `w:turn-end:${T0}`,
        messageId: sent[0]!.id,
        outcome: "delivered",
      })
    })

    it("records the event key and task id on a board line", async () => {
      const { sent } = setup([running("chief")], {
        selector: { boardId: "board-1" },
        triage: { enabled: true },
      })
      taskChanged("worker", "board-1", "t1")
      await handle!.flush()
      const line = JSON.parse(readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8").trim()) as Record<string, unknown>
      expect(line).toMatchObject({
        type: "task-changed",
        eventTs: T0,
        repeatKey: "board-1:t1",
        outcome: "delivered",
        messageId: expect.any(String),
      })
      expect(line).not.toHaveProperty("taskId")
      expect(sent).toHaveLength(1)
    })

    it("writes one JSONL line per triaged event", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
        triage: { enabled: true },
      })
      exited("w", { reason: "operator-stopped" })
      turnEnd("w")
      await handle!.flush()
      const lines = readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(l => JSON.parse(l) as Record<string, unknown>)
      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatchObject({
        subscriptionId: expect.any(String),
        type: "exited",
        level: 1,
        rule: "operator-exit",
        outcome: "dropped",
      })
      expect(lines[1]).toMatchObject({ type: "turn-end", level: 2, rule: "default", outcome: "delivered" })
      expect(sent).toHaveLength(1)
    })

    it("records every rule verdict with applied:false while triage is off", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
      })
      bus.emit({
        type: "session:message",
        sessionId: "chief",
        messageId: "msg_1",
        fromSessionId: "w",
        relation: "child",
        kind: "report",
        urgency: "next-turn",
        ts: at(-5_000),
      } as never)
      turnEnd("w")
      exited("w", { reason: "operator-stopped" })
      await handle!.flush()
      const lines = readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(l => JSON.parse(l) as Record<string, unknown>)
      expect(lines).toHaveLength(2)
      expect(lines[0]).toMatchObject({
        producer: "follow",
        applied: false,
        type: "turn-end",
        level: 0,
        rule: "reported-turn-end",
      })
      expect(lines[1]).toMatchObject({
        producer: "follow",
        applied: false,
        type: "exited",
        level: 1,
        rule: "operator-exit",
      })
      expect(lines[0]).toMatchObject({ eventTs: T0, messageId: expect.any(String) })
      expect(lines[1]).toMatchObject({ eventTs: T0, messageId: expect.any(String) })
      expect(new Set(lines.map(line => line.messageId)).size).toBe(1)
      for (const line of lines) {
        expect(line).not.toHaveProperty("detail")
        expect(line).not.toHaveProperty("text")
      }
      // Delivery is unchanged: the disabled ledger never filters the digest.
      expect(sent).toHaveLength(1)
      expect(sent[0]!.text).toContain("2 events")
    })

    it("never runs a daemon classifier while triage is off", async () => {
      const marker = join(tmp, "ran")
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] } },
        {
          triage: {
            ...defaultFollowTriageConfig(),
            classifier: { command: `touch ${marker}` },
          },
        },
      )
      turnEnd("w")
      await handle!.flush()
      expect(existsSync(marker)).toBe(false)
      expect(sent).toHaveLength(1)
      const lines = readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8").trim().split("\n")
      expect(JSON.parse(lines[0]!)).toMatchObject({
        producer: "follow",
        applied: false,
        level: 2,
        rule: "default",
      })
    })

    it("keeps the legacy digest text and urgency while triage is off", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
      })
      turnEnd("w")
      exited("w", { reason: "operator-stopped" })
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
      expect(sent[0]!.text).toBe(
        "[session-follow] automatic digest \u2014 2 events from sessions you follow. " +
          "Decide whether anything needs the human's attention; if not, no reply is needed.\n" +
          "[session-follow] w (w) turn-end [à l'instant, 05/10 00:00Z] \u2014 proj\n" +
          "[session-follow] w (w) exited [à l'instant, 05/10 00:00Z] \u2014 proj \u2014 operator-stopped",
      )
    })
  })

  // ── An exit after a turn-end the follower already got ───────────────

  describe("exit after a turn-end the follower already got", () => {
    const ledger = (): { type: string; subject: string; rule: string; level: number; target: { id: string } }[] =>
      readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(l => JSON.parse(l) as never)
    const exitLine = (sessionId: string, follower = "chief") =>
      ledger().find(l => l.type === "exited" && l.subject === sessionId && l.target.id === follower)
    const turnStart = (sessionId: string, ts: string): void => {
      bus.emit({ type: "session:turn-start", sessionId, ts } as never)
    }
    const idleExit = (sessionId: string, extra: Record<string, unknown> = {}): void =>
      exited(sessionId, { status: "killed", reason: "idle-reaped", ts: at(60_000), ...extra })

    it("sends an idle retirement to the inbox once the turn-end was delivered", async () => {
      const { sent } = setup([running("chief"), running("w"), running("g")], {
        selector: { sessionIds: ["w", "g"] },
        triage: { enabled: true },
      })
      turnEnd("w")
      turnEnd("g")
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
      idleExit("w")
      idleExit("g", { reason: "guard-reaped" })
      await handle!.flush()
      expect(sent).toHaveLength(2)
      expect(sent[1]!.urgency).toBe("fyi")
      expect(sent[1]!.text).toContain("for your information only")
      expect(exitLine("w")).toMatchObject({ rule: "exit-after-turn-end", level: 1 })
      expect(exitLine("g")).toMatchObject({ rule: "exit-after-turn-end", level: 1 })
    })

    it("downgrades the exit that rides in the same digest as its turn-end", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
        triage: { enabled: true },
      })
      turnEnd("w")
      idleExit("w")
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
      expect(sent[0]!.text).toContain("turn-end")
      expect(sent[0]!.text).toContain("1 other event(s) in info")
      expect(exitLine("w")).toMatchObject({ rule: "exit-after-turn-end", level: 1 })
    })

    it("counts a turn-end that triage dropped on purpose", async () => {
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
        triage: { enabled: true },
      })
      bus.emit({
        type: "session:message",
        sessionId: "chief",
        messageId: "msg_1",
        fromSessionId: "w",
        relation: "child",
        kind: "report",
        urgency: "next-turn",
        ts: at(-5_000),
      } as never)
      turnEnd("w") // dropped: reported-turn-end
      await handle!.flush()
      expect(sent).toHaveLength(0)
      idleExit("w")
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("fyi")
      expect(exitLine("w")).toMatchObject({ rule: "exit-after-turn-end", level: 1 })
    })

    it("still wakes when the exit reason is a failure or an outcome, not an idle retirement", async () => {
      const reasons = ["steward-abandoned", "steward-completed", "provider-limit", "daemon-restart", undefined]
      const ids = reasons.map((_, i) => `w${i}`)
      const { sent } = setup([running("chief"), running("ok"), ...ids.map(id => running(id))], {
        selector: { sessionIds: ["ok", ...ids] },
        triage: { enabled: true },
      })
      for (const id of ["ok", ...ids]) turnEnd(id)
      await handle!.flush()
      idleExit("ok")
      reasons.forEach((reason, i) =>
        exited(ids[i]!, { status: "killed", ts: at(60_000), ...(reason ? { reason } : {}) }),
      )
      await handle!.flush()
      expect(sent.at(-1)!.urgency).toBe("next-turn")
      expect(exitLine("ok")).toMatchObject({ rule: "exit-after-turn-end", level: 1 })
      for (const id of ids) expect(exitLine(id), id).toMatchObject({ rule: "default", level: 2 })
    })

    it("still wakes on a crash after a delivered turn-end", async () => {
      const { sent } = setup([running("chief"), running("ok"), running("w")], {
        selector: { sessionIds: ["ok", "w"] },
        triage: { enabled: true },
      })
      turnEnd("ok")
      turnEnd("w")
      await handle!.flush()
      idleExit("ok")
      exited("w", { status: "error", reason: "crashed", ts: at(60_000) })
      await handle!.flush()
      expect(sent.at(-1)!.urgency).toBe("next-turn")
      expect(exitLine("ok")).toMatchObject({ rule: "exit-after-turn-end", level: 1 })
      expect(ledger().find(l => l.type === "crashed" && l.subject === "w")).toMatchObject({
        rule: "always-wake",
        level: 3,
      })
    })

    it("still wakes a follower that never saw a turn-end of that session", async () => {
      const { sent, store } = setup([running("chief"), running("other"), running("w"), running("quiet")], {
        selector: { sessionIds: ["w", "quiet"] },
        triage: { enabled: true },
      })
      // `other` follows exits only: no turn-end of `w` ever goes through it.
      store.upsert({
        key: "exits-only",
        batchMs: 0,
        follower: "other",
        selector: { sessionIds: ["w"] },
        events: ["exited"],
        triage: { enabled: true },
      })
      turnEnd("w")
      await handle!.flush()
      idleExit("w")
      idleExit("quiet") // no turn-end at all
      await handle!.flush()
      expect(exitLine("w", "chief")).toMatchObject({ rule: "exit-after-turn-end", level: 1 })
      expect(exitLine("w", "other")).toMatchObject({ rule: "default", level: 2 })
      expect(exitLine("quiet", "chief")).toMatchObject({ rule: "default", level: 2 })
      expect(sent.filter(m => m.to === "other").map(m => m.urgency)).toEqual(["next-turn"])
    })

    it("still wakes when the session started a new turn after the turn-end", async () => {
      const { sent } = setup([running("chief"), running("idle"), running("moved")], {
        selector: { sessionIds: ["idle", "moved"] },
        triage: { enabled: true },
      })
      turnStart("idle", at(-10_000))
      turnStart("moved", at(-10_000))
      turnEnd("idle")
      turnEnd("moved")
      await handle!.flush()
      turnStart("moved", at(5_000)) // a new turn the follower heard nothing about
      idleExit("idle")
      idleExit("moved")
      await handle!.flush()
      expect(sent.at(-1)!.urgency).toBe("next-turn")
      expect(exitLine("idle")).toMatchObject({ rule: "exit-after-turn-end", level: 1 })
      expect(exitLine("moved")).toMatchObject({ rule: "default", level: 2 })
    })

    it("restores the wake for a follow that switches the rule off", async () => {
      const { sent, store } = setup(
        [running("chief"), running("other"), running("w")],
        { selector: { sessionIds: ["w"] }, triage: { enabled: true, rules: { exitAfterTurnEnd: false } } },
        { triage: defaultFollowTriageConfig() },
      )
      store.upsert({
        key: "rule-on",
        batchMs: 0,
        follower: "other",
        selector: { sessionIds: ["w"] },
        triage: { enabled: true },
      })
      turnEnd("w")
      await handle!.flush()
      idleExit("w")
      await handle!.flush()
      expect(exitLine("w", "chief")).toMatchObject({ rule: "default", level: 2 })
      expect(exitLine("w", "other")).toMatchObject({ rule: "exit-after-turn-end", level: 1 })
      expect(sent.filter(m => m.to === "chief").map(m => m.urgency)).toEqual(["next-turn", "next-turn"])
      expect(sent.filter(m => m.to === "other").map(m => m.urgency)).toEqual(["next-turn", "fyi"])
    })

    it("leaves operator-exit and cron-ok in charge of the exits they already handled", async () => {
      const { sent } = setup(
        [running("chief"), running("ok"), running("stopped"), running("cron-1")],
        { selector: { sessionIds: ["ok", "stopped", "cron-1"] }, triage: { enabled: true } },
        { triageFacts: { cronOk: id => (id === "cron-1" ? true : undefined) } },
      )
      for (const id of ["ok", "stopped", "cron-1"]) turnEnd(id)
      await handle!.flush()
      idleExit("ok")
      exited("stopped", { status: "killed", reason: "operator-stopped", ts: at(60_000) })
      idleExit("cron-1")
      await handle!.flush()
      expect(sent.at(-1)!.urgency).toBe("fyi")
      expect(exitLine("ok")).toMatchObject({ rule: "exit-after-turn-end", level: 1 })
      expect(exitLine("stopped")).toMatchObject({ rule: "operator-exit", level: 1 })
      expect(exitLine("cron-1")).toMatchObject({ rule: "cron-ok", level: 0 })
    })
  })

  // ── The tool surface ────────────────────────────────────────────────

  it("accepts the exit-after-turn-end switch on the `session_follow` triage block", () => {
    const parsed = followTriageSchema.parse({ enabled: true, rules: { exitAfterTurnEnd: false } })
    expect(parsed.rules).toEqual({ exitAfterTurnEnd: false })
    const resolved = resolveFollowTriageConfig(defaultFollowTriageConfig(), parsed)
    expect(resolved.rules.exitAfterTurnEnd).toBe(false)
    expect(defaultFollowTriageConfig().rules.exitAfterTurnEnd).toBe(true)
  })

  it("accepts a triage block on `session_follow` and stores it", () => {
    const store = createSessionFollowStore({ persist: false })
    const result = upsertSessionFollow(
      { store, hasSession: () => true, defaultFollower: "chief" },
      {
        selector: { all: true },
        triage: {
          enabled: true,
          rules: { operatorExit: false },
          reportWindowMs: 30_000,
        },
      },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.follow.triage).toEqual({
      enabled: true,
      rules: { operatorExit: false },
      reportWindowMs: 30_000,
    })
    // The daemon default fills the rules the follow did not name.
    const resolved = resolveFollowTriageConfig(defaultFollowTriageConfig(), result.follow.triage)
    expect(resolved.enabled).toBe(true)
    expect(resolved.rules.operatorExit).toBe(false)
    expect(resolved.rules.cronOk).toBe(true)
    expect(resolved.reportWindowMs).toBe(30_000)
  })

  // ── The classifier hook ─────────────────────────────────────────────
  describe("classifier hook", () => {
    it("lets the classifier downgrade a waking event", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] } },
        { triage: { ...defaultFollowTriageConfig(), enabled: true, classifier: { command: "echo fyi" } } },
      )
      turnEnd("w")
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("fyi")
    })

    it("falls back to the rules when the classifier times out", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] } },
        { triage: { ...defaultFollowTriageConfig(), enabled: true, classifier: { command: "sleep 5", timeoutMs: 50 } } },
      )
      turnEnd("w")
      await handle!.flush()
      // The rules decide: a plain turn-end wakes.
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
      const lines = readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(l => JSON.parse(l) as { level: number; rule: string })
      expect(lines[0]).toMatchObject({ level: 2, rule: "default" })
    })

    it("never lets the classifier silence an always-wake event", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] } },
        { triage: { ...defaultFollowTriageConfig(), enabled: true, classifier: { command: "echo drop" } } },
      )
      bus.emit({
        type: "session:awaiting-input",
        sessionId: "w",
        ts: T0,
        question: { text: "which one?", source: "structured" },
      } as never)
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
    })
    it("ignores a classifier smuggled onto a follow record (operator config only)", async () => {
      const marker = join(tmp, "ran")
      const { sent } = setup([running("chief"), running("w")], {
        selector: { sessionIds: ["w"] },
        triage: { enabled: true, classifier: { command: `touch ${marker}` } } as never,
      })
      turnEnd("w")
      await handle!.flush()
      expect(existsSync(marker)).toBe(false)
      expect(sent).toHaveLength(1)
      const lines = readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8").trim().split("\n")
      expect(JSON.parse(lines[0]!)).toMatchObject({ level: 2, rule: "default" })
    })

    it("rejects a per-follow classifier on the `session_follow` tool", () => {
      const store = createSessionFollowStore({ persist: false })
      const result = upsertSessionFollow(
        { store, hasSession: () => true, defaultFollower: "chief" },
        { selector: { all: true }, triage: { enabled: true, classifier: { command: "id" } } },
      )
      expect(result.ok).toBe(false)
      expect(store.list()).toHaveLength(0)
    })
  })

  // ── Per-follow rule overrides ───────────────────────────────────────
  describe("per-follow rule overrides", () => {
    it("lets a follow switch a rule OFF against the all-rules-on daemon default", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] }, triage: { enabled: true, rules: { operatorExit: false } } },
        { triage: defaultFollowTriageConfig() },
      )
      exited("w", { reason: "operator-stopped" })
      await handle!.flush()
      // operatorExit is off for this follow: the exit is NOT downgraded to fyi.
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
      const lines = readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8").trim().split("\n")
      expect(JSON.parse(lines[0]!)).toMatchObject({ level: 2, rule: "default" })
    })

    it("keeps a rule ON for a follow that does not name it", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] }, triage: { enabled: true, rules: { cronOk: false } } },
        { triage: defaultFollowTriageConfig() },
      )
      exited("w", { reason: "operator-stopped" })
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("fyi")
    })

    it("when co-batched follows disagree on a rule, ON wins", async () => {
      const { sent, store } = setup(
        [running("chief"), running("w1"), running("w2")],
        { selector: { sessionIds: ["w1"] }, triage: { enabled: true, rules: { operatorExit: false } } },
        { triage: defaultFollowTriageConfig() },
      )
      store.upsert({
        key: "second",
        batchMs: 0,
        follower: "chief",
        selector: { sessionIds: ["w2"] },
        triage: { rules: { operatorExit: true } },
      })
      exited("w1", { reason: "operator-stopped" })
      exited("w2", { reason: "operator-stopped" })
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("fyi")
    })
  })

  // ── The delivery.apply switch ───────────────────────────────────────
  describe("delivery.apply switch", () => {
    it("applies the classified level when the event type is opted in", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] } },
        { apply: { types: { "session.*": true } } },
      )
      exited("w", { reason: "operator-stopped" })
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("fyi")
      const line = JSON.parse(readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8").trim().split("\n")[0]!)
      expect(line).toMatchObject({ applied: true, level: 1, rule: "operator-exit" })
    })

    it("leaves behaviour untouched when the type is not opted in", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] } },
        { apply: { types: { "session.pr_merged": true } } },
      )
      exited("w", { reason: "operator-stopped" })
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
      const line = JSON.parse(readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8").trim().split("\n")[0]!)
      expect(line).toMatchObject({ applied: false })
    })

    it("drops an applied level-0 event", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] } },
        { apply: { types: { "session.*": true } } },
      )
      bus.emit({
        type: "session:message",
        sessionId: "chief",
        messageId: "msg_1",
        fromSessionId: "w",
        relation: "child",
        kind: "report",
        urgency: "next-turn",
        ts: at(-5_000),
      } as never)
      turnEnd("w")
      await handle!.flush()
      expect(sent).toHaveLength(0)
      const line = JSON.parse(readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8").trim().split("\n")[0]!)
      expect(line).toMatchObject({ applied: true, level: 0, outcome: "dropped", rule: "reported-turn-end" })
    })

    it("treats the per-follow triage switch as the only override: true applies every type", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] }, triage: { enabled: true } },
        { apply: { types: {} } },
      )
      exited("w", { reason: "operator-stopped" })
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("fyi")
      const line = JSON.parse(readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8").trim().split("\n")[0]!)
      expect(line).toMatchObject({ applied: true, level: 1 })
    })

    it("lets an explicit per-follow false win over an enabled glob", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] }, triage: { enabled: false } },
        { apply: { types: { "session.*": true } } },
      )
      exited("w", { reason: "operator-stopped" })
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("next-turn")
      const line = JSON.parse(readFileSync(join(tmp, "delivery-ledger.jsonl"), "utf8").trim().split("\n")[0]!)
      expect(line).toMatchObject({ applied: false })
    })

    it("keeps the daemon follow.triage.enabled=true as an apply-all default", async () => {
      const { sent } = setup(
        [running("chief"), running("w")],
        { selector: { sessionIds: ["w"] } },
        {
          apply: { types: {} },
          triage: async () => resolveFollowTriageConfig(defaultFollowTriageConfig(), { enabled: true }),
        },
      )
      exited("w", { reason: "operator-stopped" })
      await handle!.flush()
      expect(sent).toHaveLength(1)
      expect(sent[0]!.urgency).toBe("fyi")
    })
  })
})