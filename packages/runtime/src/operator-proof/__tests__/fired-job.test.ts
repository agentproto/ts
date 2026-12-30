/** A job fired by hand has the rights of the job, not those of whoever asked: it is answered as the automatic tick is. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  createActionRegistry,
  createReactionReceiptStore,
  createReactionRunner,
  createReactionWiring,
  sessionFactsOf,
  wireSessionCompletion,
} from "../../action-hooks/index.js"
import { inRequest } from "../../apps/isolated/reach.js"
import { createCronScheduler, type CronScheduler } from "../../automation/cron-scheduler.js"
import { startHeartbeat } from "../../automation/heartbeat.js"
import { createRoutineRegistrar } from "../../automation/routine-registrar.js"
import { handleCron } from "../../http/routes/cron.js"
import { registerCronTools } from "../../orchestration/cron-tools.js"
import { currentRunLaunchers, withRunLaunchers } from "../../orchestration/run-launchers-context.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import { inProcessTools } from "../../tools/guarded-call/in-process-tools.js"
import type { CallerProof } from "../caller.js"
import { ensureOperatorCredentialFile, operatorCredentialHeaders } from "../client.js"
import { currentCallerProof, runWithProof } from "../context.js"
import { configureClaimClassifier } from "../counts.js"
import { noteAnonymousOperatorChange, resetAnonymousOperatorPolicy } from "../policy.js"
import { resetReservedActCounts, withReservedActCounting } from "../reserved-acts.js"
import { withRequestProof } from "../request.js"

interface Seen { proof: string | undefined; launchers: unknown; inRequest: boolean }

let home: string
let prev: string | undefined
const seen: Seen[] = []
const schedulers: CronScheduler[] = []
const see = (): void => void seen.push({ proof: currentCallerProof()?.kind, launchers: currentRunLaunchers(), inRequest: inRequest() })

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "fired-job-"))
  prev = process.env.AGENTPROTO_HOME
  process.env.AGENTPROTO_HOME = home
  ensureOperatorCredentialFile()
  resetReservedActCounts()
  resetAnonymousOperatorPolicy()
  noteAnonymousOperatorChange()
  seen.length = 0
})
afterEach(() => {
  vi.useRealTimers()
  for (const s of schedulers.splice(0)) s.shutdown()
  if (prev === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = prev
  configureClaimClassifier(() => "unknown")
  rmSync(home, { recursive: true, force: true })
})

/** The daemon's own call of a tool that needs the owner: gated as in the daemon, dispatched in process. */
function daemonTools() {
  const server = new McpServer({ name: "t", version: "0.0.0" })
  withReservedActCounting(server).registerTool("permissions_respond", { description: "stub" }, async () => {
    see()
    return { content: [{ type: "text" as const, text: "answered" }] }
  })
  withReservedActCounting(server).registerTool("routine_set_enabled", { description: "stub" }, async () => {
    see()
    return { content: [{ type: "text" as const, text: "set" }] }
  })
  withReservedActCounting(server).registerTool("look", { description: "stub" }, async () => {
    see()
    return { content: [{ type: "text" as const, text: "seen" }] }
  })
  return inProcessTools(async () => server)
}

async function cron(tool = "permissions_respond") {
  const sessionEvents = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents, persist: false })
  const scheduler = createCronScheduler({ sessionEvents, registry, dispatchTool: daemonTools().call, workspace: home })
  schedulers.push(scheduler)
  const job = await scheduler.create({ schedule: "* * * * *", action: { kind: "tool", tool }, createdBy: { kind: "operator" } })
  // The job id is in the message: taken out so two jobs' answers compare.
  const answers = () => scheduler.runs({ jobId: job.id }).runs.map(r => ({ ok: r.ok, error: r.error?.replaceAll(job.id, "job") }))
  return { scheduler, registry, job, answers }
}

const as = <T>(kind: CallerProof["kind"], fn: () => T): T => runWithProof({ current: () => ({ kind }) as CallerProof }, fn)

/** What the automatic tick gets from the same job. */
async function tickAnswer() {
  vi.useFakeTimers()
  const { scheduler, answers } = await cron()
  await vi.advanceTimersByTimeAsync(61_000)
  vi.useRealTimers()
  await vi.waitFor(() => expect(answers()).toHaveLength(1))
  const [first] = answers()
  scheduler.shutdown()
  expect(first?.error).toContain("operator_proof_required")
  return first
}

function cronTool(c: Awaited<ReturnType<typeof cron>>) {
  const server = new McpServer({ name: "c", version: "0.0.0" })
  registerCronTools(withReservedActCounting(server), { cronScheduler: c.scheduler, registry: c.registry })
  const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }> }> })._registeredTools
  return (jobId: string) => tools.cron_run!.handler({ jobId }, {})
}

describe("a job fired by hand", () => {
  it("cron_run with the owner's proof gets the tick's answer, and the call itself still sees the proof", async () => {
    const tick = await tickAnswer()
    writeFileSync(join(home, "config.json"), JSON.stringify({ defaults: { identity: { anonymousOperator: { refuse: ["host_exec_and_auth", "permission_answer"] } } } }))
    noteAnonymousOperatorChange()
    const c = await cron()
    const fire = cronTool(c)
    expect((await as("anonymous", () => fire(c.job.id))).isError).toBe(true)
    expect((await as("operator", () => fire(c.job.id))).isError).toBeFalsy()
    expect(c.answers()).toEqual([tick])
    expect(seen).toEqual([])
  })

  it("POST /cron/:id/run with the owner's proof gets the tick's answer and keeps the request's reach", async () => {
    const tick = await tickAnswer()
    const c = await cron()
    const look = await cron("look")
    const server = createServer(
      withRequestProof((req, res) => {
        const path = (req.url ?? "").split("?")[0]!
        void handleCron(req, res, path, path.includes(look.job.id) ? look.scheduler : c.scheduler)
      }),
    )
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r))
    try {
      for (const id of [c.job.id, look.job.id]) {
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/cron/${id}/run`
        const res = await fetch(url, { method: "POST", body: "", headers: operatorCredentialHeaders({ url, method: "POST", body: "", env: {} }) })
        expect(res.status).toBe(200)
      }
    } finally {
      await new Promise<void>(r => server.close(() => r()))
    }
    expect(c.answers()).toEqual([tick])
    expect(seen).toEqual([{ proof: undefined, launchers: undefined, inRequest: true }])
  })

  it("keeps the run launchers, and an anonymous caller stays anonymous", async () => {
    const c = await cron("look")
    const launchers = [{ sessionId: "sess_a" }] as never
    await withRunLaunchers(launchers, () => as("operator", () => c.scheduler.run(c.job.id)))
    await as("anonymous", () => c.scheduler.run(c.job.id))
    expect(seen.map(s => [s.proof, s.launchers])).toEqual([[undefined, launchers], ["anonymous", undefined]])
  })

  // Not a default act: inside the run it is judged on the proof as it is, so no proof at all would pass it.
  it.each(["claim", "invalid", "app-device"] as const)("a %s caller stays refused for an act the operator closed", async kind => {
    writeFileSync(join(home, "config.json"), JSON.stringify({ defaults: { identity: { anonymousOperator: { refuse: ["host_exec_and_auth"] } } } }))
    noteAnonymousOperatorChange()
    configureClaimClassifier(() => "unknown") // a claim of a session that ended
    const c = await cron("routine_set_enabled")
    const proof = { kind, claimedSessionId: "sess_ended", of: "operator-proof" } as unknown as CallerProof
    await runWithProof({ current: () => proof }, () => c.scheduler.run(c.job.id))
    expect(c.answers()[0]?.error).toContain("operator_proof_required")
    expect(seen).toEqual([])
  })

  it.each(["operator", "paired", "session", "scope", "app"] as const)("a %s proof does not go into the run", async kind => {
    const c = await cron("look")
    await as(kind, () => c.scheduler.run(c.job.id))
    expect(seen.map(s => s.proof)).toEqual([undefined])
  })

  it("an app's own access firing an owner act is refused, as on the tick", async () => {
    const c = await cron()
    await as("app", () => c.scheduler.run(c.job.id))
    expect(c.answers()[0]?.error).toContain("operator_proof_required")
    expect(seen).toEqual([])
  })

  it("two requests at once do not mix", async () => {
    const a = await cron()
    const b = await cron()
    const after: Array<string | undefined> = []
    await Promise.all(
      ([["operator", a], ["anonymous", b]] as const).map(([kind, c]) =>
        as(kind, async () => {
          await c.scheduler.run(c.job.id)
          after.push(currentCallerProof()?.kind)
        }),
      ),
    )
    expect(a.answers()).toEqual(b.answers())
    expect(a.answers()[0]?.error).toContain("operator_proof_required")
    expect(after.sort()).toEqual(["anonymous", "operator"])
  })

  it("routine_trigger with the owner's proof is answered as without any", async () => {
    const dir = join(home, ".routines", "answer")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "ROUTINE.md"), "---\nschema: routine/v1\nid: answer\ndescription: test\nschedule:\n  kind: manual\ntarget:\n  tool: permissions_respond\n---\n")
    const c = await cron()
    const registrar = createRoutineRegistrar({ workspace: home, cronScheduler: c.scheduler, dispatchTool: daemonTools().call })
    const unasked = await registrar.trigger("answer")
    expect(unasked.summary).toContain("operator_proof_required")
    expect(await as("operator", () => registrar.trigger("answer"))).toEqual(unasked)
  })

  it.each(["operator", "paired", "app", undefined] as const)("an event routine is refused an owner act when the event came from a %s request", async kind => {
    const bus = createSessionEventBus()
    const registry = createSessionsRegistry({ sessionEvents: bus, persist: false, transcriptDir: join(home, "transcripts") })
    wireSessionCompletion({ bus, getSession: id => registry.get(id) })
    const store = createReactionReceiptStore({ filePath: join(home, "receipts.json"), debounceMs: 60_000, log: () => {} })
    const runner = createReactionRunner({ bus, store, bindings: [], log: () => {} })
    const dispatchTool = daemonTools().call
    const wiring = createReactionWiring({
      runner,
      builtin: [],
      eventBindings: () => registrar.eventBindings(),
      conversion: {
        registry: createActionRegistry(),
        dispatchTool,
        getSessionFacts: id => {
          const desc = registry.get(id)
          return desc ? sessionFactsOf(desc) : undefined
        },
        workspaceRoot: home,
      },
      log: () => {},
    })
    const { scheduler } = await cron()
    const registrar = createRoutineRegistrar({ workspace: home, cronScheduler: scheduler, dispatchTool, onReconciled: () => wiring.refresh() })
    const dir = join(home, ".routines", "on-done")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "ROUTINE.md"), "---\nschema: routine/v1\nid: on-done\ndescription: test\nschedule:\n  kind: event\n  on: agentproto:session-completed\ntarget:\n  tool: permissions_respond\n---\n")
    runner.start()
    try {
      await registrar.reconcile()
      const session = registry.spawnAgent({ workspaceSlug: "default", cwd: home, adapterSlug: "mock", agentSession: { sessionId: "live", async close() {} } as never })
      const end = (): unknown => registry.closeWithOutcome(session.id, { verdict: "done", source: "declared" })
      if (kind === undefined) end()
      else as(kind, end)
      await vi.waitFor(() => expect(store.rows().map(r => r.status)).toEqual([expect.stringMatching(/failed|dead|done/)]))
      expect(store.rows()[0]!.status).not.toBe("done")
      expect(seen).toEqual([])
    } finally {
      runner.stop()
    }
  })

  // Real timers: a faked one does not run its callback in the context that set it.
  it("a manual heartbeat tick, and the timer it sets, carry no proof", async () => {
    const file = join(home, "HEARTBEAT.md")
    const every = (value: string): void => writeFileSync(file, `---\nagent: a\nevery: ${value}\n---\nbeat\n`)
    every("1h")
    const heartbeat = startHeartbeat({
      workspace: home,
      conversations: { open: async () => ({}), appendTurn: async () => ({}) } as never,
      events: { emit: () => {} } as never,
      buildAgent: async () => ({ generate: async () => (see(), { text: "ok" }) }),
    })
    const timers = vi.spyOn(globalThis, "setInterval")
    try {
      heartbeat.start()
      await vi.waitFor(() => expect(timers).toHaveBeenCalledTimes(1))
      every("2h")
      await as("operator", () => heartbeat.fireNow())
      every("1s")
      await as("anonymous", () => heartbeat.fireNow())
      expect(seen.map(s => s.proof)).toEqual([undefined, "anonymous"])
      await vi.waitFor(() => expect(seen).toHaveLength(3), { timeout: 4_000 })
      expect(seen[2]!.proof).toBeUndefined()
    } finally {
      heartbeat.stop()
      timers.mockRestore()
    }
  })
})
