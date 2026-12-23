/**
 * `approval_wait` through the real wrapper (`withToolDetach` + `resolveDetach`), the real
 * `registerApprovalTools`, engine, bus and `wireApprovalWake`, and a tool-job registry on a temp dir.
 */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createSessionEventBus } from "../../sessions/event-bus.js"
import type { SessionDescriptor } from "../../sessions/types.js"
import type { SessionMessage } from "../../messaging/session-message.js"
import { isBuiltinDetachTool, resolveDetach } from "../../tool-jobs/detach-config.js"
import { createToolJobRegistry } from "../../tool-jobs/registry.js"
import { registerToolJobTools } from "../../tool-jobs/tools.js"
import type { ToolJob } from "../../tool-jobs/types.js"
import { waitAdapterOf } from "../../tool-jobs/wait-adapters.js"
import { withToolDetach } from "../../tool-jobs/with-tool-detach.js"
import { createApprovalsEngine, type ApprovalsEngine } from "../engine.js"
import { readApprovalRecord } from "../store.js"
import { UI_CARD_CHANNEL, WEB_CLICK_CHANNEL } from "../registry.js"
import { registerApprovalTools } from "../tools.js"
import { wireApprovalWake } from "../wake.js"

const evidence = { ipAddress: "1.2.3.4", userAgent: "test" }
const CALLER = "sess_a"
const parse = (r: unknown): any => JSON.parse((r as { content: Array<{ text: string }> }).content[0]!.text)

let home: string
let jobsDir: string
let engine: ApprovalsEngine
let registry: ReturnType<typeof createToolJobRegistry>
let reports: ToolJob[]
let sent: Array<{ to: string; text: string }>
let client: Client

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
  vi.setSystemTime(new Date("2026-12-23T10:00:00Z"))
  home = mkdtempSync(join(tmpdir(), "apr-e2e-"))
  jobsDir = mkdtempSync(join(tmpdir(), "apr-e2e-jobs-"))
  const bus = createSessionEventBus()
  engine = createApprovalsEngine({ homeDir: home, sessionEvents: bus, channels: [UI_CARD_CHANNEL, WEB_CLICK_CHANNEL] })
  const sessions = new Map<string, Partial<SessionDescriptor>>([[CALLER, { id: CALLER, status: "running", startedAt: "2026-12-01T10:00:00Z" }]])
  sent = []
  wireApprovalWake({
    registry: {
      get: id => sessions.get(id) as SessionDescriptor | undefined,
      list: () => [...sessions.values()] as SessionDescriptor[],
      sendMessage: async (msg: SessionMessage) => {
        sent.push({ to: msg.to, text: msg.text })
      },
    },
    sessionEvents: bus,
    getApproval: id => engine.get(id),
  })
  registry = createToolJobRegistry({ dir: jobsDir })
  // A closure over this test's own array: a settle of a job left running by an earlier
  // test (its real file writes finish late) must not land in this test's reports.
  const own: ToolJob[] = []
  reports = own
  registry.onSettle(j => own.push(j))
  const raw = new McpServer({ name: "t", version: "0" })
  const server = withToolDetach(raw, {
    callerSessionId: CALLER,
    registry,
    resolve: resolveDetach,
    injectsArgument: isBuiltinDetachTool,
    waitAdapterOf,
  })
  registerApprovalTools(server, { engine, callerSessionId: CALLER })
  registerToolJobTools(server, { registry, callerSessionId: CALLER, stopWaitMs: 50 })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await raw.connect(b)
  client = new Client({ name: "c", version: "0" })
  await client.connect(a)
})

afterEach(() => {
  engine.dispose()
  vi.useRealTimers()
  rmSync(home, { recursive: true, force: true })
  rmSync(jobsDir, { recursive: true, force: true })
})

const ask = (extra: { expiresAt?: string } = {}) =>
  engine.request({ kind: "send", title: "Send it", preview: {}, payload: { x: 1 }, ...extra }, { operator: true })

const wait = async (id: string, detach?: "always" | "auto") =>
  parse(await client.callTool({ name: "approval_wait", arguments: { id, ...(detach ? { detach } : {}) } }))

/** Let the microtasks and the fire-and-forget file writes of a settle go through. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(1)
}

/**
 * The settle is notified only after real file writes (mkdir, writeFile, chmod),
 * which fake ticks do not wait for: poll on a real-time limit instead.
 */
const settled = (count: number): Promise<void> =>
  vi.waitFor(() => expect(reports).toHaveLength(count), { timeout: 5_000, interval: 5 })

describe("approval_wait through the wrapper", () => {
  it("detached then approved: one settle, the report holds the final record, no notice", async () => {
    const rec = ask()
    const detached = await wait(rec.id, "always")
    expect(detached).toMatchObject({ detached: true, tool: "approval_wait" })
    expect(engine.getLateWake(rec.id)).toEqual([{ sessionId: CALLER, jobId: detached.jobId }])

    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await flush()
    await settled(1)

    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ id: detached.jobId, status: "done" })
    expect(parse(reports[0]!.result)).toMatchObject({ id: rec.id, status: "approved" })
    expect(sent).toEqual([])
    // The subscription goes away with the job, a few ticks after it ended.
    await vi.waitFor(() => expect(readApprovalRecord(home, rec.id)!.lateWake).toBeUndefined())
  })

  it("no approval tool output carries the late targets", async () => {
    const rec = ask()
    const detached = await wait(rec.id, "always")
    const raw = async (name: string, args: Record<string, unknown>): Promise<string> =>
      (await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }> }).content[0]!.text
    const outputs = [await raw("approval_get", { id: rec.id })]
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    outputs.push(await raw("approval_get", { id: rec.id }), await raw("approval_wait", { id: rec.id }))
    for (const out of outputs) {
      expect(out).not.toContain("lateWake")
      expect(out).not.toContain(detached.jobId)
    }
    // End on its own settle: the job must not outlive the test and report into the next one.
    await settled(1)
  })

  it("an approval that expires with nobody reading it settles the detached wait", async () => {
    const rec = ask({ expiresAt: new Date(Date.now() + 60_000).toISOString() })
    const detached = await wait(rec.id, "always")
    await vi.advanceTimersByTimeAsync(61_000)
    await flush()
    await settled(1)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ id: detached.jobId, status: "done" })
    expect(parse(reports[0]!.result)).toMatchObject({ id: rec.id, status: "expired" })
    expect(sent).toEqual([])
  })

  it("tool_job_cancel: stopped true, the target leaves the record on disk, the decision prompts nobody", async () => {
    const rec = ask()
    const detached = await wait(rec.id, "always")
    const cancelled = parse(await client.callTool({ name: "tool_job_cancel", arguments: { jobId: detached.jobId } }))
    expect(cancelled).toMatchObject({ cancelled: true, stopped: true })
    await flush()
    await vi.waitFor(() => expect(readApprovalRecord(home, rec.id)!.lateWake).toBeUndefined(), { timeout: 5_000, interval: 5 })
    // A cancelled job notifies onSettle: take the count once its own report is in.
    await settled(1)
    expect(reports[0]).toMatchObject({ id: detached.jobId, status: "cancelled" })

    const before = reports.length
    await engine.decideByChannel(rec.id, "approve", WEB_CLICK_CHANNEL, evidence)
    await flush()
    expect(sent).toEqual([])
    expect(reports.length).toBe(before)
    expect(reports.every(r => r.status !== "done")).toBe(true)
  })

  it("session kill (cancelAllForCaller): the target leaves the record, no report, no prompt", async () => {
    const rec = ask()
    const detached = await wait(rec.id, "always")
    expect(registry.cancelAllForCaller(CALLER)).toBe(1)
    await flush()
    // Silent by design (no report): wait on the job's final status instead.
    await vi.waitFor(async () => expect((await registry.read(detached.jobId))?.status).toBe("cancelled"), { timeout: 5_000, interval: 5 })
    await vi.waitFor(() => expect(readApprovalRecord(home, rec.id)!.lateWake).toBeUndefined(), { timeout: 5_000, interval: 5 })

    await engine.decideByChannel(rec.id, "deny", WEB_CLICK_CHANNEL, evidence)
    await flush()
    expect(sent).toEqual([])
    expect(reports.filter(r => r.status === "done")).toEqual([])
  })

  it("detach always on an approval already decided settles with the real record", async () => {
    const rec = ask()
    await engine.decideByChannel(rec.id, "deny", WEB_CLICK_CHANNEL, evidence)
    const detached = await wait(rec.id, "always")
    await flush()
    await settled(1)
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ id: detached.jobId, status: "done" })
    expect(parse(reports[0]!.result)).toMatchObject({ id: rec.id, status: "denied" })
    expect(sent).toEqual([])
    await vi.waitFor(() => expect(readApprovalRecord(home, rec.id)!.lateWake).toBeUndefined(), { timeout: 5_000, interval: 5 })
  })
})
