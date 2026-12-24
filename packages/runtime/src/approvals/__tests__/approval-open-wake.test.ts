/**
 * Who an approval wakes when it opens, in one place (`resumption/open-wake.ts`), and what the
 * in-process waiting sites do with it. States are tried as a table.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createApprovalsEngine, type ApprovalsEngine } from "../engine.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../registry.js"
import { openWakeFor } from "../resumption/open-wake.js"
import { requestHumanApproval } from "../human-approval.js"
import { SHARED_CLAUDE_DESKTOP_ID } from "../../messaging/session-message.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import type { ApprovalRequester } from "../types.js"

const evidence = { ipAddress: "1.2.3.4", userAgent: "test" }
let home: string
let engine: ApprovalsEngine

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "approval-open-wake-"))
  engine = createApprovalsEngine({ homeDir: home, sessionEvents: createSessionEventBus(), channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
})
afterEach(() => {
  engine.dispose()
  rmSync(home, { recursive: true, force: true })
})

const open = (requester: ApprovalRequester, wake?: Parameters<typeof engine.request>[0]["wake"]) =>
  engine.request({ kind: "k", title: "t", preview: {}, payload: { n: Math.random() }, ...(wake !== undefined ? { wake } : {}) }, requester)

describe("openWakeFor: requester x requested wake", () => {
  const rows: Array<[string, ApprovalRequester, Parameters<typeof openWakeFor>[1], unknown]> = [
    ["session, nothing asked", { sessionId: "sess_a" }, undefined, { sessionId: "sess_a" }],
    ["session, opted out", { sessionId: "sess_a" }, false, undefined],
    ["session, names another session: its own only", { sessionId: "sess_a" }, { sessionId: "sess_other" }, { sessionId: "sess_a" }],
    ["session, names an agent label: its own only", { sessionId: "sess_a" }, { agent: "ops" }, { sessionId: "sess_a" }],
    ["shared claude-desktop name", { sessionId: SHARED_CLAUDE_DESKTOP_ID }, undefined, undefined],
    ["shared claude-desktop name with an explicit target", { sessionId: SHARED_CLAUDE_DESKTOP_ID }, { sessionId: "sess_x" }, undefined],
    ["operator, nothing asked", { operator: true }, undefined, undefined],
    ["operator, trusted in-process target", { operator: true }, { sessionId: "sess_t" }, { sessionId: "sess_t" }],
    ["operator, opted out", { operator: true }, false, undefined],
  ]
  it.each(rows)("%s", (_name, requester, requested, expected) => {
    expect(openWakeFor(requester, requested)).toEqual(expected)
  })

  it("the engine stores exactly that, for every opening path", () => {
    for (const [, requester, requested, expected] of rows) {
      expect(open(requester, requested).wake, JSON.stringify(requester)).toEqual(expected)
    }
  })
})

describe("armWake", () => {
  it("arms only a pending request opened by that session, once", () => {
    const opened = open({ sessionId: "sess_a" }, false)
    expect(opened.wake).toBeUndefined()
    expect(engine.armWake(opened.id, "sess_b")).toBe(false)
    expect(engine.armWake(opened.id, "sess_a")).toBe(true)
    expect(engine.get(opened.id)?.wake).toEqual({ sessionId: "sess_a", armedByWait: true })
    expect(engine.armWake(opened.id, "sess_a")).toBe(false)
    expect(engine.armWake("missing", "sess_a")).toBe(false)
  })

  it("never arms an operator request, the shared name, or a terminal request", async () => {
    const op = open({ operator: true })
    expect(engine.armWake(op.id, "sess_a")).toBe(false)
    const shared = open({ sessionId: SHARED_CLAUDE_DESKTOP_ID })
    expect(engine.armWake(shared.id, SHARED_CLAUDE_DESKTOP_ID)).toBe(false)
    const done = open({ sessionId: "sess_a" }, false)
    await engine.decideByChannel(done.id, "deny", WEB_CLICK_CHANNEL, evidence)
    expect(engine.armWake(done.id, "sess_a")).toBe(false)
  })
})

describe("requestHumanApproval: no second message while it waits; a late answer wakes", () => {
  const input = (n: number) => ({ kind: "k", title: "t", preview: {}, payload: { n }, expiresAt: new Date(Date.now() + 60_000).toISOString() })

  it("a decided wait leaves no wake on the record", async () => {
    const pending = requestHumanApproval(engine as never, input(1), { sessionId: "sess_a" }, { deadline: Date.now() + 5_000, waitSliceMs: 50 })
    await new Promise(r => setTimeout(r, 20))
    const id = engine.list({ status: "pending" })[0]!.id
    expect(engine.get(id)?.wake).toBeUndefined()
    await engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(await pending).toMatchObject({ outcome: "decided", status: "approved" })
    expect(engine.get(id)?.wake).toBeUndefined()
  })

  it("a wait aborted while the request stays open arms the wake of the session that waited", async () => {
    const abort = new AbortController()
    const pending = requestHumanApproval(engine as never, input(2), { sessionId: "sess_a" }, { deadline: Date.now() + 5_000, signal: abort.signal, waitSliceMs: 50 })
    await new Promise(r => setTimeout(r, 20))
    const id = engine.list({ status: "pending" })[0]!.id
    abort.abort()
    expect(await pending).toEqual({ outcome: "cancelled" })
    expect(engine.get(id)).toMatchObject({ status: "pending", wake: { sessionId: "sess_a", armedByWait: true } })
  })

  it("abandon, retry, decide: one answer. A wake the caller asked for is never taken back", async () => {
    const req = { kind: "k", target: "action:demo:send", title: "t", preview: {}, payload: { n: 9 }, expiresAt: new Date(Date.now() + 60_000).toISOString(), intake: { operationId: "op_wake_1", reuse: true as const, enforceRefusal: true as const } }
    const abort = new AbortController()
    const first = requestHumanApproval(engine as never, req, { sessionId: "sess_a" }, { deadline: Date.now() + 5_000, signal: abort.signal, waitSliceMs: 50 })
    await new Promise(r => setTimeout(r, 20))
    const id = engine.list({ status: "pending" })[0]!.id
    abort.abort()
    await first
    expect(engine.get(id)?.wake).toEqual({ sessionId: "sess_a", armedByWait: true })
    const second = requestHumanApproval(engine as never, req, { sessionId: "sess_a" }, { deadline: Date.now() + 5_000, waitSliceMs: 50 })
    await new Promise(r => setTimeout(r, 20))
    expect(engine.get(id)?.wake).toBeUndefined()
    await engine.decideByChannel(id, "approve", WEB_CLICK_CHANNEL, evidence)
    expect(await second).toMatchObject({ outcome: "decided", status: "approved" })
    expect(engine.get(id)?.wake).toBeUndefined()
  })

  it("the retried wait that stops again arms the wake again", async () => {
    const req = { kind: "k", target: "action:demo:send", title: "t", preview: {}, payload: { n: 10 }, expiresAt: new Date(Date.now() + 60_000).toISOString(), intake: { operationId: "op_wake_2", reuse: true as const, enforceRefusal: true as const } }
    for (let i = 0; i < 2; i++) {
      const abort = new AbortController()
      const p = requestHumanApproval(engine as never, req, { sessionId: "sess_a" }, { deadline: Date.now() + 5_000, signal: abort.signal, waitSliceMs: 50 })
      await new Promise(r => setTimeout(r, 20))
      abort.abort()
      await p
    }
    const id = engine.list({ status: "pending" })[0]!.id
    expect(engine.get(id)?.wake).toEqual({ sessionId: "sess_a", armedByWait: true })
  })

  it("disarmWake leaves a wake the caller asked for", () => {
    const asked = open({ sessionId: "sess_a" })
    expect(engine.get(asked.id)?.wake).toEqual({ sessionId: "sess_a" })
    expect(engine.disarmWake(asked.id, "sess_a")).toBe(false)
    expect(engine.get(asked.id)?.wake).toEqual({ sessionId: "sess_a" })
  })

  it("an operator caller has nobody to wake, aborted or not", async () => {
    const abort = new AbortController()
    const pending = requestHumanApproval(engine as never, input(3), { operator: true }, { deadline: Date.now() + 5_000, signal: abort.signal, waitSliceMs: 50 })
    await new Promise(r => setTimeout(r, 20))
    const id = engine.list({ status: "pending" })[0]!.id
    abort.abort()
    await pending
    expect(engine.get(id)?.wake).toBeUndefined()
  })
})

describe("requestHumanApproval: the wait stops at the instant the answer falls", () => {
  const fake = (over: { armed: boolean; later: "approved" | "pending" }) => {
    const calls: string[] = []
    const engine = {
      request: () => ({ id: "apr_x", status: "pending" as const }),
      wait: async () => undefined, // the record vanished from the wait, or the wait was cut
      consume: () => undefined,
      armWake: () => {
        calls.push("arm")
        return over.armed
      },
      get: () => ({ id: "apr_x", status: over.later }),
    }
    return { engine, calls }
  }
  const input = { kind: "k", title: "t", preview: {}, payload: {}, expiresAt: new Date(Date.now() + 60_000).toISOString() }

  it("armWake refused because the request is no longer pending: the caller gets the real answer, not a stop", async () => {
    const { engine } = fake({ armed: false, later: "approved" })
    expect(await requestHumanApproval(engine as never, input, { sessionId: "sess_a" }, { deadline: Date.now() + 5_000 })).toEqual({ outcome: "decided", status: "approved", id: "apr_x" })
  })

  it("armWake accepted: the stop stands and a late answer will wake", async () => {
    const { engine, calls } = fake({ armed: true, later: "pending" })
    expect(await requestHumanApproval(engine as never, input, { sessionId: "sess_a" }, { deadline: Date.now() + 5_000 })).toEqual({ outcome: "disappeared" })
    expect(calls).toEqual(["arm"])
  })

  it("armWake refused but the request is still pending (already armed): the stop stands", async () => {
    const { engine } = fake({ armed: false, later: "pending" })
    expect(await requestHumanApproval(engine as never, input, { sessionId: "sess_a" }, { deadline: Date.now() + 5_000 })).toEqual({ outcome: "disappeared" })
  })
})
