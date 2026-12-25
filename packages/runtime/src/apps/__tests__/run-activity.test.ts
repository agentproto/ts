/**
 * `activity`: whether the work of an `app_run` is over. The pure rule first,
 * then `app_status` on real sessions, which stay open after their turn.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { registerAppTools } from "../tools.js"
import {
  activityMessage, readRunActivity, runActivity, sessionActivity, trackSequence,
  type Activity, type ActivitySessions, type SessionActivityInput,
} from "../run-activity.js"
import { initDataRoot } from "../data-markers.js"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"

const NOW = Date.parse("2026-01-01T12:00:00.000Z")
const ago = (ms: number): string => new Date(NOW - ms).toISOString()
/** Alive, idle, one clean turn done. */
const idle: SessionActivityInput = {
  status: "running", busy: false, turnsCompleted: 1, lastTurnReason: "completed", lastTurnEndedAt: ago(60_000),
}
const errored: SessionActivityInput = {
  ...idle, lastTurnReason: "error", lastTurnErroredAt: ago(60_000), lastTurnErrorMessage: "credit balance is too low",
}
const OK: Activity = { state: "succeeded" }

describe("sessionActivity", () => {
  it.each<[string, SessionActivityInput | undefined, Activity]>([
    ["clean turn, session open", idle, OK],
    ["errored turn, session open", errored, { state: "error", reason: "turn-error", message: "credit balance is too low" }],
    ["interrupted turn", { ...idle, lastTurnReason: "aborted" }, { state: "error", reason: "interrupted" }],
    ["interrupted turn after an errored one", { ...errored, lastTurnReason: "aborted" }, { state: "error", reason: "interrupted" }],
    ["turn cut by the watchdog", { ...idle, lastTurnReason: "watchdog-timeout" }, { state: "error", reason: "timeout" }],
    ["turn cut by its own limit", { ...idle, lastTurnReason: "max_turns" }, { state: "error", reason: "turn-limit" }],
    ["starting", { status: "starting" }, { state: "busy", reason: "not-started" }],
    ["no turn finished yet", { ...idle, turnsCompleted: 0 }, { state: "busy", reason: "not-started" }],
    ["new turn running after an error", { ...errored, busy: true }, { state: "busy" }],
    ["queued prompt", { ...idle, queuedPrompts: 1 }, { state: "busy", reason: "queued" }],
    ["pending question", { ...idle, awaitingInput: true }, { state: "waiting", reason: "question" }],
    ["held permission mid-turn", { ...idle, busy: true, awaitingPermission: true }, { state: "waiting", reason: "permission" }],
    ["busy sub-agent", { ...idle, childrenBusy: 1 }, { state: "waiting", reason: "subagent" }],
    ["background task", { ...idle, waitingOn: [{ kind: "background-task", target: { type: "task", id: "t" } }] }, { state: "waiting", reason: "background-task" }],
    ["untracked background task", { ...idle, pendingBgTasks: 1 }, { state: "waiting", reason: "background-task" }],
    ["only watched by a supervisor", { ...idle, waitingOn: [{ kind: "supervisor", target: { type: "session", id: "p" } }] }, OK],
    ["retry scheduled", { ...errored, nextTurnRetryAt: ago(-5_000) }, { state: "waiting", reason: "retry" }],
    ["retry sent, its turn not started", { ...errored, lastTurnRetryAt: ago(1_000) }, { state: "busy", reason: "retry" }],
    ["retry policy, just failed", { ...errored, turnRetry: {}, lastTurnEndedAt: ago(500) }, { state: "busy", reason: "retry" }],
    ["retry policy, gave up", { ...errored, turnRetry: {}, lastTurnRetryAt: ago(90_000) }, { state: "error", reason: "turn-error", message: "credit balance is too low" }],
    ["restart scheduled after a crash", { ...idle, status: "error", nextRestartAt: ago(-5_000) }, { state: "waiting", reason: "retry" }],
    ["restart policy, just crashed", { ...idle, status: "error", restartPolicy: {}, endedAt: ago(500) }, { state: "busy", reason: "retry" }],
    ["process gone mid-turn, row still running", { ...idle, busy: true, processAlive: false }, { state: "error", reason: "failed" }],
    ["process gone after a clean turn, row still running", { ...idle, processAlive: false }, { state: "error", reason: "failed" }],
    ["process just gone, restart policy", { ...idle, processAlive: false, restartPolicy: {}, lastActivityAt: ago(500) }, { state: "busy", reason: "retry" }],
    ["process gone for good, restart policy", { ...idle, processAlive: false, restartPolicy: {}, lastActivityAt: ago(11_000) }, { state: "error", reason: "failed" }],
    ["process gone, restart policy, no sign of life", { status: "running", processAlive: false, restartPolicy: {} }, { state: "error", reason: "failed" }],
    ["crashed", { ...idle, status: "error", lastError: "process gone" }, { state: "error", reason: "failed", message: "process gone" }],
    ["stopped by the user after a clean turn", { ...idle, status: "killed" }, { state: "error", reason: "stopped" }],
    ["stopped by the operator", { ...idle, status: "killed", endedReason: "operator-stopped" }, { state: "error", reason: "stopped" }],
    ["stopped mid-turn by a daemon restart", { ...idle, status: "killed", endedReason: "daemon-restart", killedMidTurn: true }, { state: "error", reason: "killed-mid-turn" }],
    ["retired while idle after a clean turn", { ...idle, status: "killed", endedReason: "idle-reaped" }, OK],
    ["exited before any turn", { status: "exited" }, { state: "error", reason: "no-turn" }],
    ["gone", undefined, { state: "error", reason: "gone" }],
  ])("%s", (_name, session, expected) => {
    expect(sessionActivity(session, NOW)).toEqual(expected)
  })
})

describe("runActivity", () => {
  const busy: Activity = { state: "busy" }
  const failed: Activity = { state: "error", reason: "turn-error" }
  const wf = (status: string, startedAt = "1", workflowId = "w") => ({ workflowId, status, startedAt })
  it.each<[string, Parameters<typeof runActivity>[0], Activity]>([
    ["every agent done", { status: "running", sessions: [OK, OK] }, OK],
    ["one still busy, one failed", { status: "running", sessions: [failed, busy] }, busy],
    ["one failed", { status: "running", sessions: [OK, failed] }, failed],
    ["no session", { status: "running", sessions: [] }, { state: "error", reason: "no-session" }],
    ["stopped", { status: "cancelled", sessions: [OK] }, { state: "error", reason: "stopped" }],
    ["stopped, a workflow still parked", { status: "cancelled", sessions: [OK], workflowRuns: [wf("awaiting-approval")] }, { state: "error", reason: "stopped" }],
    ["stopped, a session still waiting", { status: "cancelled", sessions: [{ state: "waiting", reason: "question" }] }, { state: "error", reason: "stopped" }],
    ["stopped, then a new message", { status: "cancelled", sessions: [busy] }, busy],
    ["closed on a crash, the session restarts by itself", { status: "failed", sessions: [{ state: "waiting", reason: "retry" }] }, { state: "waiting", reason: "retry" }],
    ["failed to start", { status: "failed", error: "not installed", sessions: [] }, { state: "error", reason: "failed", message: "not installed" }],
    ["finished run, new message", { status: "succeeded", sessions: [busy] }, busy],
    ["between two agents", { status: "running", sessions: [OK], remaining: "pending" }, { state: "busy", reason: "sequence" }],
    ["first agent failed, next to come", { status: "running", sessions: [failed], remaining: "pending" }, { state: "busy", reason: "sequence" }],
    ["sequence lost with the daemon", { status: "running", sessions: [OK], remaining: "lost" }, { state: "error", reason: "sequence-interrupted" }],
    ["workflow running", { status: "running", sessions: [OK], workflowRuns: [wf("running")] }, { state: "waiting", reason: "workflow" }],
    ["workflow awaiting approval", { status: "running", sessions: [OK], workflowRuns: [wf("awaiting-approval")] }, { state: "waiting", reason: "workflow" }],
    ["workflow failed", { status: "running", sessions: [OK], workflowRuns: [wf("done", "2", "other"), wf("failed")] }, { state: "error", reason: "workflow" }],
    ["workflow repaired by a later run", { status: "running", sessions: [OK], workflowRuns: [wf("done", "2"), wf("failed")] }, OK],
  ])("%s", (_name, input, expected) => {
    expect(runActivity(input)).toEqual(expected)
  })
})

describe("readRunActivity", () => {
  type Row = NonNullable<ReturnType<ActivitySessions["get"]>>
  const read = (rows: Row[], over: { sequence?: string[]; appRunId?: string } = {}) =>
    readRunActivity(
      { appRunId: "r", status: "running", sessions: [{ agentId: "a", sessionId: "s" }], ...over },
      { get: id => rows.find(r => r.id === id), list: () => rows },
      [],
    ).run

  it("a sub-agent that is itself waiting keeps its parent waiting; a finished one does not", () => {
    const lead = { ...idle, id: "s" }
    const mid = { ...idle, id: "c", parentSessionId: "s" }
    const leaf = { ...idle, id: "d", parentSessionId: "c" }
    expect(read([lead, mid, leaf])).toEqual(OK)
    expect(read([lead, { ...mid, awaitingPermission: true }])).toEqual({ state: "waiting", reason: "subagent" })
    expect(read([lead, mid, { ...leaf, queuedPrompts: 1 }])).toEqual({ state: "waiting", reason: "subagent" })
    expect(read([lead, { ...mid, status: "killed" }])).toEqual(OK)
  })

  it("follows a session that a migration moved to another id", () => {
    const old = { ...errored, id: "s", status: "killed", endedReason: "restarted", continuedTo: "s2" }
    expect(read([old, { ...idle, id: "s2", busy: true }])).toEqual({ state: "busy" })
    expect(read([old, { ...idle, id: "s2" }])).toEqual(OK)
  })

  it("a sequence is pending only while this process advances it", async () => {
    let finish!: () => void
    const tracked = trackSequence("seq", new Promise<void>(resolve => { finish = resolve }))
    const run = { appRunId: "seq", sequence: ["a", "b"] }
    expect(read([{ ...idle, id: "s" }], run)).toEqual({ state: "busy", reason: "sequence" })
    finish()
    await tracked
    expect(read([{ ...idle, id: "s" }], run)).toEqual({ state: "error", reason: "sequence-interrupted" })
  })
})

describe("activityMessage", () => {
  it("hides credentials and paths, keeps the sentence, and stays short", () => {
    const text = activityMessage(
      "Bad key sk-ant-REDACTED\nin /Users/someone/.config/auth.json or ~/.codex/auth.json, see https://example.com/docs/errors (and/or retry)",
    )!
    expect(text).not.toMatch(/abcdefghijkl|someone|auth\.json|\n/)
    expect(text).toContain("https://example.com/docs/errors (and/or retry)")
    for (const path of [
      "/etc/passwd", "C:\\Users\\someone\\x.json", "d:/work/someone", "file:///Users/someone/x", "FILE:///home/someone",
      "~/x", "~someone/x", "\\\\server\\someone\\x", "//server/someone", "//server/someone/x",
    ]) {
      for (const before of ["", "open ", "ENOENT:", "(", "'"]) expect(activityMessage(`${before}${path}`)).toBe(`${before.trim()}${before === "open " ? " " : ""}[path]`)
    }
    for (const kept of ["Please run /login", "and/or", "./src/a/b.ts", "http://localhost:8080/a/b?c=/d", "wss://host/a/b", "1/2/3"]) expect(activityMessage(kept)).toBe(kept)
    expect(activityMessage("x".repeat(5_000))).toHaveLength(200)
    expect(activityMessage(" \n ")).toBeUndefined()
  })
})

const CLEAN = [{ kind: "text-delta", text: "Done." }, { kind: "turn-end", reason: "completed" }]

describe("app_status activity", () => {
  let dir: string
  let client: Client
  let server: McpServer
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-run-end-"))
    initDataRoot(join(homedir(), ".agentproto", "app-data"))
  })
  afterEach(async () => {
    await client.close()
    await server.close()
    await rm(dir, { recursive: true, force: true })
  })

  /** Each turn plays the next entry of `turns`; a function is awaited first, so a test can hold a turn open. */
  async function launch(turns: (Record<string, unknown>[] | (() => Promise<void>))[], args: Record<string, unknown> = {}) {
    await defineApp({
      id: "@acme/audit",
      name: "Audit",
      agents: ["auditor", "writer"].map(id => ({
        agent: defineAgent({ schema: "agent/v1", id, description: "Works.", model: "claude-sonnet-5" }),
        body: "You work.",
      })),
    }).emit(dir)
    const resolveAgentAdapter = (async () => ({
      commandPreview: "claude-code",
      startSession: async () => ({
        sessionId: "s",
        send: async function* () {
          const turn = turns.shift() ?? CLEAN
          if (typeof turn === "function") await turn()
          yield* typeof turn === "function" ? CLEAN : turn
        },
        cancel: async () => {},
        close: async () => {},
      }),
    })) as unknown as AgentAdapterResolver
    const registry = createSessionsRegistry({ sessionEvents: createSessionEventBus(), persist: false })
    server = new McpServer({ name: "t", version: "0.0.0" })
    registerAppTools(server, { registry, resolveAgentAdapter, listRegisteredToolIds: async () => [] } as Parameters<typeof registerAppTools>[1])
    const [a, b] = InMemoryTransport.createLinkedPair()
    client = new Client({ name: "c", version: "0.0.0" })
    await Promise.all([server.connect(a), client.connect(b)])
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[] }
      return JSON.parse(res.content[0]!.text)
    }
    await call("app_install", { dir })
    const ran = await call("app_run", { appId: "@acme/audit", adapter: "claude-code", agents: ["auditor"], prompt: "Audit it.", ...args })
    const sessionId = ran.sessions[0].sessionId as string
    const status = () => call("app_status", { appRunId: ran.appRunId })
    const turnsDone = (n: number) => expect.poll(() => registry.get(sessionId)?.turnsCompleted).toBe(n)
    return { ran, sessionId, registry, call, status, turnsDone }
  }

  it("turn succeeded: activity says so while the process, and `status`, are still running", async () => {
    const { sessionId, registry, status, turnsDone, call, ran } = await launch([CLEAN])
    await turnsDone(1)
    expect(registry.get(sessionId)).toMatchObject({ status: "running", busy: false })
    expect(await status()).toMatchObject({
      status: "running", activity: OK, sessions: [{ agentId: "auditor", status: "running", activity: OK }],
    })
    const full = await call("app_status", { appRunId: ran.appRunId, full: true })
    expect(full).toMatchObject({ activity: OK, sessions: [{ activity: OK, descriptor: { id: sessionId } }] })
  })

  it("turn errored: activity carries the error", async () => {
    const { status, turnsDone } = await launch([[
      { kind: "error", error: { message: "credit balance is too low" } },
      { kind: "turn-end", reason: "error" },
    ]])
    await turnsDone(1)
    const activity = { state: "error", reason: "turn-error", message: expect.stringContaining("credit balance is too low") }
    expect(await status()).toMatchObject({ status: "running", activity, sessions: [{ activity }] })
  })

  it("a new message after the end makes the run busy, then over again", async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const { sessionId, registry, status, turnsDone } = await launch([CLEAN, () => held])
    await turnsDone(1)
    expect((await status()).activity).toEqual(OK)
    registry.enqueuePrompt(sessionId, "One more thing.")
    await expect.poll(async () => (await status()).activity.state).toBe("busy")
    release()
    await turnsDone(2)
    expect((await status()).activity).toEqual(OK)
  })

  it("a turn the user interrupts reads interrupted, not as a breakdown", async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const { sessionId, registry, status, turnsDone } = await launch([() => held])
    await expect.poll(() => registry.get(sessionId)?.busy).toBe(true)
    const interrupted = registry.interruptSession(sessionId)
    release()
    await interrupted
    await turnsDone(1)
    expect(await status()).toMatchObject({ status: "running", activity: { state: "error", reason: "interrupted" } })
    expect((await status()).activity.message).toBeUndefined()
  })

  it("a stopped run is not a success", async () => {
    const { call, ran, status, turnsDone } = await launch([CLEAN])
    await turnsDone(1)
    await call("app_stop", { appRunId: ran.appRunId })
    expect(await status()).toMatchObject({ status: "cancelled", activity: { state: "error", reason: "stopped" } })
  })

  it("a background sequence stays busy between two agents", async () => {
    const { status, turnsDone, call, ran } = await launch([CLEAN], { sequence: ["auditor", "writer"], wait: false })
    await turnsDone(1)
    expect(await status()).toMatchObject({
      status: "running", activity: { state: "busy", reason: "sequence" }, sessions: [{ agentId: "auditor", activity: OK }],
    })
    await call("app_stop", { appRunId: ran.appRunId })
    expect((await status()).activity).toEqual({ state: "error", reason: "stopped" })
  })
})
