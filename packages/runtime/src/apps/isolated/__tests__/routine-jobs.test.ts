import type { IncomingMessage } from "node:http"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it, vi } from "vitest"

import { createCronScheduler } from "../../../automation/cron-scheduler.js"
import { withHiddenOutput } from "../../../automation/cron-redact.js"
import { declaredFailureHostOf, setOperatorChannelProbe } from "../../../automation/declared-failure.js"
import { createWebhookNotifier } from "../../../webhook-notifier.js"
import { createRoutineRegistrar, type RoutineRegistrar } from "../../../automation/routine-registrar.js"
import { isolationInputOf, ownOrigin } from "../../../http/edge.js"
import { currentRunApp } from "../../../orchestration/run-launchers-context.js"
import { createSessionEventBus } from "../../../sessions/event-bus.js"
import { createSessionsRegistry } from "../../../sessions/sessions.js"
import { routineJobGuards } from "../../../workflows/routine-job-app.js"
import { appDoorRefusal, installIsolation, installRoutines, isolatedAppRefusal, runWithReach } from "../reach.js"
import { readIsolationSetting } from "../settings.js"
import { handleCron } from "../../../http/routes/cron.js"
import { runWithProof } from "../../../operator-proof/context.js"
import type { CallerProof } from "../../../operator-proof/caller.js"

const RULES = "@acme/rules-desk"
const OTHER = "@acme/other-desk"
const registry = { getApp: (id: string) => ([RULES, OTHER].includes(id) ? {} : undefined) }
const dirs: string[] = []
let restore: (() => void) | undefined
afterEach(() => { control.agent = false; control.observe = undefined; setOperatorChannelProbe(undefined); control.readable = true; control.enabled = true; restore?.(); restore = undefined; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const routineFile = (dir: string, name: string): string => {
  const d = join(dir, ".agentproto", "routines", name)
  mkdirSync(d, { recursive: true })
  const file = join(d, "ROUTINE.md")
  writeFileSync(file, `---\nschema: routine/v1\nid: ${name}\ndescription: t\nschedule:\n  kind: cron\n  cron: "0 4 * * *"\ntarget:\n${control.agent ? "  agent:\n    harness: claude-code\n    prompt: work" : "  tool: app_data_list"}\n---\n`)
  return file
}

/** The real scheduler, registrar and wiring of `workflows/subsystem.ts`, with a tool that records who it acts for. */
const control = { fail: false, readable: true, enabled: true, agent: false, observe: undefined as import("../../../automation/cron-scheduler.js").CronTurnObserver | undefined }
async function rig(isolated: unknown[] = [RULES], reconcile = true) {
  restore = installIsolation(isolationInputOf(registry, { setting: readIsolationSetting({ isolated }) }))
  const dir = mkdtempSync(join(tmpdir(), "routine-jobs-"))
  dirs.push(dir)
  const seen: Array<{ tool: string; inputs: unknown; app: string | undefined; refused: boolean }> = []
  const sessionEvents = createSessionEventBus()
  let registrar: RoutineRegistrar | undefined
  const sessions = createSessionsRegistry({ sessionEvents, persistPath: join(dir, "sessions.json") })
  const record = async (tool: string, inputs: unknown) => {
    if (tool === "agent_start" && control.agent) {
      const d = sessions.spawnAgent({ workspaceSlug: "w", cwd: dir, adapterSlug: "mock", depth: 0, agentSession: { sessionId: "acp", async *send() { return }, async cancel() {}, async close() {} } } as never)
      return { content: [{ type: "text", text: JSON.stringify({ id: d.id }) }] }
    }
    seen.push({ tool, inputs, app: currentRunApp(), refused: isolatedAppRefusal(RULES) !== undefined }); return { ...(control.fail ? { isError: true } : {}), content: [{ type: "text", text: "SECRET-OF-APP" }] } }
  const guards = routineJobGuards(() => registrar, id => inner.get(id))
  const events: Array<Record<string, unknown>> = []
  sessionEvents.onAny(ev => { if (ev.type.startsWith("cron:")) events.push(ev as never) })
  const inner = createCronScheduler({
    sessionEvents: guards.announceOn(sessionEvents), registry: sessions,
    daemonMcpUrl: "http://127.0.0.1:1/mcp", workspace: dir, persist: false,
    resolveSandboxProvider: (async () => { throw new Error("none") }) as never, getAuthProfile: (() => undefined) as never,
    dispatchTool: record,
    runForJob: guards.runForJob,
    ...(control.observe ? { observeTurn: control.observe } : {}),
  } as never)
  const scheduler = withHiddenOutput(inner, guards.hidden)
  const file = routineFile(dir, "nightly")
  const src = (appId: string) => ({ appId, id: "nightly", file, appDir: dir, workflows: [] })
  registrar = createRoutineRegistrar({ workspace: dir, cronScheduler: scheduler, dispatchTool: record, appRoutines: () => { if (!control.readable) throw new Error("apps not readable"); return [src(RULES)] }, appRoutineEnabled: () => control.enabled })
  const reg = registrar
  const restoreIso = restore
  const restoreRoutines = installRoutines({ appsOfRoutine: r => reg.appsOfRoutine(r), appsOfJob: j => reg.appsOfJob(j), routineOfJob: j => reg.routineOfJob(j), settled: () => reg.settled(), jobOf: id => inner.get(id) })
  restore = () => { restoreRoutines(); restoreIso?.() }
  if (reconcile) await registrar.reconcile()
  const job = scheduler.list().find(j => j.label === `routine:${RULES}/nightly`)!
  return { scheduler, inner, events, registrar, job, seen, src, dir, file, sessions, guards }
}
const noOrigin = { headers: {}, socket: { localPort: 4711 } } as unknown as IncomingMessage
const operatorProof: CallerProof = { kind: "operator" }
const asOperator = <T,>(fn: () => T): T => runWithReach(noOrigin, () => runWithProof({ current: () => operatorProof }, fn))
const page = { headers: { origin: "http://other.example" }, socket: { localPort: 4711 } } as unknown as IncomingMessage

describe("a routine an app declares fires with no request, and acts for that app only while the job is the registrar's own", () => {
  it("an intact job reaches the isolated app, and a request-made fire of it does not", async () => {
    const { scheduler, job, seen } = await rig()
    try {
      await scheduler.run(job.id)
      expect(seen.map(s => [s.tool, s.app, s.refused])).toEqual([["app_data_list", RULES, false]])
      seen.length = 0
      await runWithReach(page, () => scheduler.run(job.id))
      expect(seen.map(s => [s.app, s.refused])).toEqual([[undefined, true]])
    } finally { scheduler.shutdown() }
  })
  it("an action changed by update (as PATCH /cron/:id and cron_update do), by its tool or its inputs only, acts for nobody", async () => {
    for (const patch of [{ tool: "app_data_read" }, { inputs: { appId: RULES, path: "x" } }, { tool: "app_data_read", inputs: { appId: RULES, path: "x" } }]) {
      const { scheduler, job, seen } = await rig()
      try {
        await scheduler.update(job.id, { action: { kind: "tool", ...patch } } as never)
        await scheduler.run(job.id)
        expect(seen.map(s => [s.app, s.refused]), JSON.stringify(patch)).toEqual([[undefined, true]])
      } finally { scheduler.shutdown(); restore?.(); restore = undefined }
    }
  })
  it("another job renamed to the routine's label acts for nobody, and neither does one made with it", async () => {
    const { scheduler, job, seen } = await rig()
    try {
      const other = await scheduler.create({ label: "x", schedule: "0 0 1 1 *", action: { kind: "tool", tool: "app_data_read", inputs: { appId: RULES } }, createdBy: { kind: "system" } })
      await scheduler.update(other.id, { label: job.label } as never)
      const forged = await scheduler.create({ label: job.label, schedule: "0 0 1 1 *", action: job.action, createdBy: { kind: "system" } })
      await scheduler.run(other.id); await scheduler.run(forged.id)
      expect(seen.map(s => [s.app, s.refused])).toEqual([[undefined, true], [undefined, true]])
    } finally { scheduler.shutdown() }
  })
  it("a trigger or a manual fire made from a page does not take the authority of the app", async () => {
    const { scheduler, registrar, job, seen } = await rig()
    try {
      await runWithReach(page, () => registrar.trigger(`${RULES}/nightly`))
      await runWithReach(page, () => scheduler.run(job.id))
      expect(seen.map(s => [s.app, s.refused])).toEqual([[undefined, true], [undefined, true]])
    } finally { scheduler.shutdown() }
  })
  it("the registrar's lookups work when taken off the object (no `this`): the answer is the same as called on it", async () => {
    const { scheduler, registrar, job } = await rig()
    try {
      const { appsOfJob, appsOfRoutine, routineOfJob } = registrar
      expect(routineOfJob(job.id)).toBe(`${RULES}/nightly`)
      expect(appsOfRoutine(`${RULES}/nightly`)).toEqual(registrar.appsOfRoutine(`${RULES}/nightly`))
      expect(appsOfJob(job.id)).toEqual([RULES])
      expect(appsOfJob(job.id)).toEqual(registrar.appsOfJob(job.id))
    } finally { scheduler.shutdown() }
  })
  it("a reconcile does not arm again a job the operator paused", async () => {
    const { scheduler, registrar, job } = await rig()
    try {
      await scheduler.update(job.id, { active: false } as never)
      await registrar.reconcile()
      expect(scheduler.get(job.id)?.active).toBe(false)
    } finally { scheduler.shutdown() }
  })
  it("after a pass that could not read the apps, the owners are not known: the job's door is closed, and its output is held back", async () => {
    const { scheduler, inner, registrar, job } = await rig()
    try {
      expect(registrar.settled()).toBe(true)
      expect(registrar.appsOfJob(job.id)).toEqual([RULES])
      control.readable = false
      await registrar.reconcile()
      expect(registrar.settled()).toBe(false)
      // Nothing known is forgotten, and the doubt closes for a page.
      expect(registrar.appsOfJob(job.id)).toEqual([RULES])
      expect(runWithReach(page, () => appDoorRefusal("cron_delete", { jobId: job.id }))).toBeDefined()
      await inner.run(job.id)
      expect(JSON.stringify(runWithReach(page, () => scheduler.runs({ jobId: job.id })))).not.toMatch(/SECRET-OF-APP/)
      control.readable = true
      await registrar.reconcile()
      expect(registrar.settled()).toBe(true)
    } finally { scheduler.shutdown() }
  })
  it("trigger() while the apps cannot be read, after a readable pass, leaves the door closed and the owner named, a disabled routine included", async () => {
    const { scheduler, registrar } = await rig()
    const ref = `${RULES}/nightly`
    try {
      control.enabled = false
      await registrar.reconcile() // declared, disabled: no job, so no entry kept from a job
      expect(registrar.settled()).toBe(true)
      control.readable = false
      await registrar.trigger(ref).catch(() => undefined)
      expect(registrar.settled()).toBe(false)
      expect(registrar.appsOfRoutine(ref)).toEqual([RULES])
      expect(runWithReach(page, () => appDoorRefusal("routine_set_enabled", { ref }))).toBeDefined()
      // The operator is not shut out by the doubt.
      expect(registrar.appsOfRoutine(ref)).toEqual([RULES])
      control.readable = true
      await registrar.reconcile()
      expect(registrar.settled()).toBe(true)
      expect(runWithReach(page, () => appDoorRefusal("routine_set_enabled", { ref }))).toBeDefined()
    } finally { scheduler.shutdown() }
  })
  it("while a read is under way the registrar is not settled", async () => {
    const { scheduler, registrar } = await rig()
    try {
      expect(registrar.settled()).toBe(true)
      const pending = registrar.reconcile()
      expect(registrar.settled()).toBe(false)
      await pending
      expect(registrar.settled()).toBe(true)
      const trig = registrar.trigger(`${RULES}/nightly`).catch(() => undefined)
      expect(registrar.settled()).toBe(false)
      await trig
      expect(registrar.settled()).toBe(true)
    } finally { scheduler.shutdown() }
  })
  it("a workspace routine with the id of an app's routine does not mask the app that owns it, and a ref that starts with an isolated app's id names it", async () => {
    const { scheduler, registrar, dir } = await rig()
    const ref = `${RULES}/nightly`
    try {
      const d = join(dir, ".routines"); mkdirSync(d, { recursive: true })
      writeFileSync(join(d, "clash.md"), `---\nschema: routine/v1\nid: ${ref}\ndescription: t\nschedule:\n  kind: cron\n  cron: "0 4 * * *"\ntarget:\n  tool: app_data_list\n---\n`)
      await registrar.reconcile()
      expect(registrar.appsOfRoutine(ref)).toEqual([RULES])
      expect(runWithReach(page, () => appDoorRefusal("routine_set_enabled", { ref }))).toBeDefined()
      // An id the registrar has never read, but that says whose it is.
      expect(runWithReach(page, () => appDoorRefusal("routine_set_enabled", { ref: `${RULES}/never-seen` }))).toBeDefined()
      expect(runWithReach(page, () => appDoorRefusal("routine_set_enabled", { ref: `${OTHER}/never-seen` }))).toBeUndefined()
    } finally { scheduler.shutdown() }
  })
  it("a routine of an isolated app is fired by hand from that app only: the tick reaches it, the owner's hand fire without the app's origin does not", async () => {
    vi.useFakeTimers({ now: new Date(2027, 0, 1, 3, 59, 30) })
    let r: Awaited<ReturnType<typeof rig>>
    try {
      r = await rig()
      await vi.advanceTimersByTimeAsync(61_000)
    } finally { vi.useRealTimers() }
    const { scheduler, inner, registrar, job, seen } = r
    try {
      await vi.waitFor(() => expect(inner.runs({ jobId: job.id }).runs.map(x => x.trigger)).toEqual(["schedule"]))
      expect(seen.map(s => [s.app, s.refused])).toEqual([[RULES, false]])
      seen.length = 0
      await asOperator(() => scheduler.run(job.id))
      await asOperator(() => registrar.trigger(`${RULES}/nightly`))
      expect(seen.map(s => [s.app, s.refused])).toEqual([[undefined, true], [undefined, true]])
      seen.length = 0
      const own = { headers: { origin: ownOrigin(RULES, 4711) }, socket: { localPort: 4711 } } as unknown as IncomingMessage
      await runWithReach(own, () => scheduler.run(job.id))
      await runWithReach(own, () => registrar.trigger(`${RULES}/nightly`))
      expect(seen.map(s => s.refused)).toEqual([false, false])
    } finally { scheduler.shutdown() }
  })
  it("a routine of an app that is not isolated is left as it was (no run identity is added)", async () => {
    const { scheduler, job, seen } = await rig([OTHER])
    try {
      await scheduler.run(job.id)
      expect(seen.map(s => s.app)).toEqual([undefined])
    } finally { scheduler.shutdown() }
  })
})

describe("what a job that acted for an isolated app returned is not read back by a caller that may not reach it", () => {
  it("get, list, runs, run and update leave the text out for a page and keep it for a caller that reaches the app", async () => {
    const { scheduler, inner, job } = await rig()
    try {
      await scheduler.run(job.id)
      const text = (v: unknown): string => JSON.stringify(v)
      const reads = () => [scheduler.get(job.id), scheduler.list(), scheduler.runs({ jobId: job.id }), scheduler.runs({})]
      expect(text([inner.get(job.id), inner.runs({ jobId: job.id })]), "the scheduler itself keeps the record").toMatch(/SECRET-OF-APP/)
      for (const v of runWithReach(page, reads)) expect(text(v)).not.toMatch(/SECRET-OF-APP/)
      expect(text(await runWithReach(page, () => scheduler.update(job.id, { active: true } as never)))).not.toMatch(/SECRET-OF-APP/)
      const own = { headers: {}, socket: { localPort: 4711 } } as unknown as IncomingMessage
      expect(text(runWithReach(own, reads))).not.toMatch(/SECRET-OF-APP/) // no proof: an anonymous caller
      // After a rename the history is still the app's.
      await scheduler.update(job.id, { label: "renamed" } as never)
      expect(text(runWithReach(page, () => scheduler.runs({ jobId: job.id })))).not.toMatch(/SECRET-OF-APP/)
    } finally { scheduler.shutdown() }
  })
})

describe("a failure declared by a session of such a job goes no further than the job's error does", () => {
  /** The routine's target is an agent; its session declares a failure after the run was recorded. */
  async function declaredLate(maxFailures?: number) {
    control.agent = true
    setOperatorChannelProbe(() => true)
    const r = await rig()
    if (maxFailures) await r.scheduler.update(r.job.id, { maxConsecutiveFailures: maxFailures } as never)
    await r.scheduler.run(r.job.id)
    const sid = r.inner.runs({ jobId: r.job.id }).runs[0]!.sessionId!
    const declared = await declaredFailureHostOf(r.sessions)!.declare(sid, "SECRET-OF-APP is down")
    return { ...r, sid, declared }
  }
  const text = (v: unknown): string => JSON.stringify(v)

  it("the scheduler keeps the text; cron_get, cron_list and cron_runs leave it out for a page", async () => {
    const { scheduler, inner, job, declared } = await declaredLate()
    try {
      expect(declared).toMatchObject({ delivered: "operator" })
      expect(text([inner.get(job.id), inner.runs({ jobId: job.id })]), "the scheduler itself keeps the record").toMatch(/SECRET-OF-APP/)
      for (const v of runWithReach(page, () => [scheduler.get(job.id), scheduler.list(), scheduler.runs({ jobId: job.id }), scheduler.runs({})])) expect(text(v)).not.toMatch(/SECRET-OF-APP/)
    } finally { scheduler.shutdown() }
  })

  it("a run already recorded as a failure keeps the declared text off a page too (`declaredFailure`)", async () => {
    control.agent = true
    control.observe = async () => ({ outcome: "timeout", durationMs: 1 }) // the run is already a failure
    setOperatorChannelProbe(() => true)
    const { scheduler, inner, job, sessions } = await rig()
    try {
      await scheduler.run(job.id)
      const run = inner.runs({ jobId: job.id }).runs[0]!
      expect(run).toMatchObject({ ok: false, outcome: "timeout" })
      await declaredFailureHostOf(sessions)!.declare(run.sessionId!, "SECRET-OF-APP is down")
      expect(inner.runs({ jobId: job.id }).runs[0]).toMatchObject({ declaredFailure: "SECRET-OF-APP is down", outcome: "timeout" })
      for (const v of runWithReach(page, () => [scheduler.runs({ jobId: job.id }), scheduler.runs({})])) expect(text(v)).not.toMatch(/SECRET-OF-APP/)
    } finally { scheduler.shutdown() }
  })

  it("the announced events and the operator webhook carry the fixed text, not the declared one", async () => {
    const { scheduler, events, job } = await declaredLate()
    const original = global.fetch
    const bodies: unknown[] = []
    global.fetch = vi.fn(async (_u, init) => { bodies.push(JSON.parse(String((init as { body: string }).body))); return { ok: true } as Response }) as unknown as typeof fetch
    try {
      const mine = events.filter(e => e.jobId === job.id)
      const declaredEvent = mine.find(e => e.type === "cron:failed" && e.declared === true)
      expect(declaredEvent, "the operator is told once").toMatchObject({ error: "output kept with the app" })
      expect(text(mine)).not.toMatch(/SECRET-OF-APP/)
      const notifier = createWebhookNotifier({ globalUrl: "http://example.invalid/hook" })
      for (const e of mine) notifier.onSessionEvent(e as never)
      await new Promise(r => setTimeout(r, 0))
      expect(bodies).toHaveLength(1)
      expect(bodies[0]).toMatchObject({ event: "cron:failed", error: "output kept with the app" })
      expect(text(bodies)).not.toMatch(/SECRET-OF-APP/)
    } finally { global.fetch = original; scheduler.shutdown() }
  })

  it("an auto-pause, which daemon_health lists, names no declared text; the job is a job whose notices drop the text", async () => {
    const { inner, scheduler, job, guards } = await declaredLate(1)
    try {
      const paused = inner.get(job.id)!
      expect(paused.active).toBe(false)
      expect(text({ id: paused.id, label: paused.label, pausedReason: paused.pausedReason })).not.toMatch(/SECRET-OF-APP/)
      expect(guards.kept(job.id), "a notice to its owner or creator leaves the text out").toBe(true)
      const plain = await scheduler.create({ label: "plain", schedule: "0 0 1 1 *", action: { kind: "tool", tool: "app_data_list", inputs: {} } })
      expect(guards.kept(plain.id)).toBe(false)
    } finally { scheduler.shutdown() }
  })
})

describe("what is announced about such a job, and the window before the registrar's first pass", () => {
  it("the outcome is announced and the text is not; a job of an app that is not isolated, and a plain job, are announced as they are", async () => {
    const { scheduler, events, job } = await rig()
    try {
      await scheduler.run(job.id)
      const plain = await scheduler.create({ label: "plain", schedule: "0 0 1 1 *", action: { kind: "tool", tool: "app_data_list", inputs: {} } })
      await scheduler.run(plain.id)
      const done = events.filter(e => e.type === "cron:succeeded")
      expect(done.find(e => e.jobId === job.id)).toMatchObject({ summary: "output kept with the app" })
      expect(done.find(e => e.jobId === plain.id)).toMatchObject({ summary: expect.stringContaining("SECRET-OF-APP") })
      expect(JSON.stringify(events.filter(e => e.jobId === job.id))).not.toMatch(/SECRET-OF-APP/)
      expect(events.some(e => e.type === "cron:fired" && e.jobId === job.id)).toBe(true)
    } finally { scheduler.shutdown() }
  })
  it("a failure is announced as a failure, with the fixed text; an auto-pause says nothing of the output", async () => {
    const { scheduler, events, job } = await rig()
    control.fail = true
    try {
      await scheduler.update(job.id, { maxConsecutiveFailures: 1 } as never)
      await scheduler.run(job.id)
      const mine = events.filter(x => x.jobId === job.id)
      expect(mine.find(e => e.type === "cron:failed")).toMatchObject({ error: "output kept with the app" })
      expect(mine.some(e => e.type === "cron:unhealthy")).toBe(true)
      expect(JSON.stringify(mine)).not.toMatch(/SECRET-OF-APP/)
    } finally { control.fail = false; scheduler.shutdown() }
  })
  it("a job of an app that is not isolated is announced as it is", async () => {
    const { scheduler, events, job } = await rig([OTHER])
    try {
      await scheduler.run(job.id)
      expect(events.find(e => e.type === "cron:succeeded")).toMatchObject({ summary: expect.stringContaining("SECRET-OF-APP") })
    } finally { scheduler.shutdown() }
  })
  it("before the first pass, a system job named like a routine is held back from a reader and from the announcement while an app is isolated; a plain job is not", async () => {
    const { scheduler, inner, events } = await rig([RULES], false)
    try {
      const routine = await inner.create({ label: `routine:${RULES}/nightly`, schedule: "0 0 1 1 *", action: { kind: "tool", tool: "app_data_list", inputs: {} }, createdBy: { kind: "system" } })
      const plain = await inner.create({ label: "plain", schedule: "0 0 1 1 *", action: { kind: "tool", tool: "app_data_list", inputs: {} }, createdBy: { kind: "operator" } })
      await inner.run(routine.id); await inner.run(plain.id)
      const read = (id: string) => JSON.stringify([scheduler.get(id), scheduler.runs({ jobId: id })])
      expect(read(routine.id)).not.toMatch(/SECRET-OF-APP/)
      expect(read(plain.id)).toMatch(/SECRET-OF-APP/)
      expect(JSON.stringify(events.filter(e => e.jobId === routine.id))).not.toMatch(/SECRET-OF-APP/)
      expect(JSON.stringify(events.filter(e => e.jobId === plain.id))).toMatch(/SECRET-OF-APP/)
    } finally { scheduler.shutdown() }
  })
  it("after the first pass, a system job that is no longer labelled as a routine has an owner nobody knows: its output is read by a proven operator with no Origin and by no one else, and an operator's job is left alone", async () => {
    const { scheduler, inner } = await rig()
    try {
      const lost = await inner.create({ label: "renamed-by-hand", schedule: "0 0 1 1 *", action: { kind: "tool", tool: "app_data_list", inputs: {} }, createdBy: { kind: "system" } })
      const plain = await inner.create({ label: "plain", schedule: "0 0 1 1 *", action: { kind: "tool", tool: "app_data_list", inputs: {} }, createdBy: { kind: "operator" } })
      await inner.run(lost.id); await inner.run(plain.id)
      const read = (id: string) => JSON.stringify([scheduler.get(id), scheduler.runs({ jobId: id })])
      const asRequest = <T,>(r: IncomingMessage, proof: CallerProof, fn: () => T): T => runWithReach(r, () => runWithProof({ current: () => proof }, fn))
      const operator: CallerProof = { kind: "operator" }
      const anonymous: CallerProof = { kind: "anonymous" }
      expect(asRequest(noOrigin, operator, () => read(lost.id))).toMatch(/SECRET-OF-APP/)
      expect(asRequest(page, operator, () => read(lost.id))).not.toMatch(/SECRET-OF-APP/)
      expect(asRequest(noOrigin, anonymous, () => read(lost.id))).not.toMatch(/SECRET-OF-APP/)
      expect(runWithReach(page, () => read(lost.id))).not.toMatch(/SECRET-OF-APP/)
      expect(asRequest(page, operator, () => read(plain.id))).toMatch(/SECRET-OF-APP/)
    } finally { scheduler.shutdown() }
  })
  it("a change to such a job is refused to a page by the tool and by PATCH and DELETE /cron/:id, and it stays as it was; an operator's job is changed", async () => {
    const { scheduler, inner } = await rig()
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname
      void runWithReach(req, () => runWithProof({ current: () => operatorProof }, () => handleCron(req, res, path, scheduler))).then(handled => { if (!handled) { res.writeHead(404); res.end() } })
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const lost = await inner.create({ label: "renamed-by-hand", schedule: "0 0 1 1 *", action: { kind: "tool", tool: "app_data_list", inputs: {} }, createdBy: { kind: "system" } })
      const plain = await inner.create({ label: "plain", schedule: "0 0 1 1 *", action: { kind: "tool", tool: "app_data_list", inputs: {} }, createdBy: { kind: "operator" } })
      for (const tool of ["cron_update", "cron_delete"]) {
        expect(runWithReach(page, () => appDoorRefusal(tool, { jobId: lost.id })), tool).toBeDefined()
        expect(runWithReach(page, () => appDoorRefusal(tool, { jobId: plain.id })), tool).toBeUndefined()
        expect(asOperator(() => appDoorRefusal(tool, { jobId: lost.id })), tool).toBeUndefined()
      }
      const call = (method: string, id: string, origin?: string) => fetch(`${base}/cron/${id}`, { method, headers: { "content-type": "application/json", ...(origin ? { origin } : {}) }, ...(method === "PATCH" ? { body: JSON.stringify({ label: `routine:${RULES}/nightly` }) } : {}) })
      expect((await call("PATCH", lost.id, "http://other.example")).status).toBe(403)
      expect((await call("DELETE", lost.id, "http://other.example")).status).toBe(403)
      expect(inner.get(lost.id)?.label).toBe("renamed-by-hand")
      expect((await call("PATCH", plain.id, "http://other.example")).status).not.toBe(403)
    } finally { scheduler.shutdown(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })
  it("with no app isolated, the window holds nothing back", async () => {
    const { scheduler, inner } = await rig([], false)
    try {
      const routine = await inner.create({ label: `routine:${RULES}/nightly`, schedule: "0 0 1 1 *", action: { kind: "tool", tool: "app_data_list", inputs: {} }, createdBy: { kind: "system" } })
      await inner.run(routine.id)
      expect(JSON.stringify(scheduler.runs({ jobId: routine.id }))).toMatch(/SECRET-OF-APP/)
    } finally { scheduler.shutdown() }
  })
})
