/**
 * What a person's consent to a routine is bound to: the `v2:` fingerprint (schedule, target, trigger identity
 * and workflow file) and the in-place upgrade of a `v1:` consent; app routines bound the same way; `enabled: false`
 * in a routine's file as a pause that keeps the consent; and `{ ref: "./…" }` entries of a card read as paths.
 */

import { afterEach, describe, expect, it } from "vitest"
import { join } from "node:path"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { Readable } from "node:stream"
import type { IncomingMessage, ServerResponse } from "node:http"
import { routineFrontmatterSchema } from "@agentproto/routine"
import type { CronJob, CronScheduler } from "../automation/cron-scheduler.js"
import { createRoutineRegistrar, type AppRoutineSource, type RoutineRegistrar } from "../automation/routine-registrar.js"
import { createAgentRoutineReader } from "../routines/agent-routine-source.js"
import { compareConsent, legacyRoutineFingerprint } from "../routines/agent-routine-consent.js"
import { handleRoutineDefs } from "../http/routes/routines.js"

function fakeCron(): CronScheduler {
  const jobs = new Map<string, CronJob>()
  let n = 0
  return {
    async create({ label, schedule, timezone, recurring = true, action, createdBy }) {
      const id = `c${++n}`
      const job = { id, ...(label ? { label } : {}), schedule, ...(timezone ? { timezone } : {}), recurring, action, ...(createdBy ? { createdBy } : {}), createdAt: "", active: true } as CronJob
      jobs.set(id, job)
      return job
    },
    list: () => [...jobs.values()],
    get: id => jobs.get(id),
    runState: () => ({ running: false }),
    rearmSessionTarget: () => [],
    async update(id) {
      return jobs.get(id)!
    },
    runs: () => ({ runs: [] }),
    delete: id => void jobs.delete(id),
    async run() {
      return { fired: true }
    },
    shutdown() {},
  }
}

const dirs: string[] = []
const tmp = (): string => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "routine-binding-")))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const routine = (id: string, extra: Record<string, unknown> = {}) => ({
  schema: "routine/v1",
  id,
  description: `routine ${id}`,
  schedule: { kind: "cron", cron: "0 4 * * *" },
  target: { tool: "ping" },
  ...extra,
})

function write(path: string, frontmatter: unknown): string {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, `---\n${JSON.stringify(frontmatter)}\n---\n\nbody\n`)
  return path
}

const writeCard = (workspace: string, routines: unknown[], workflows: unknown[] = []): string =>
  write(join(workspace, ".agents", "coach", "AGENT.md"), { schema: "agent/v1", id: "coach", description: "agent coach", model: "test-model", routines, workflows })

const NAME = "agent:coach/daily"
const readConsent = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { consent: Record<string, { fingerprint: string; at: string }>; revoked: Record<string, { reason: string }> }

function agentSetup(routines: unknown[] = [{ inline: routine("daily") }]) {
  const workspace = tmp()
  const state = tmp()
  writeCard(workspace, routines)
  const cron = fakeCron()
  const agentConsentPath = join(state, "routine-consent.json")
  const make = () =>
    createRoutineRegistrar({
      workspace,
      cronScheduler: cron,
      dispatchTool: async () => ({ content: [{ text: "ok" }] }),
      agentRoutines: createAgentRoutineReader({ workspace }),
      statePath: join(state, "routine-jobs.json"),
      agentConsentPath,
    })
  return { workspace, cron, agentConsentPath, make, registrar: make() }
}

async function postEnabled(ref: string, body: unknown, registrar: RoutineRegistrar): Promise<{ status: number; body: { message?: string } }> {
  const req = Object.assign(Readable.from([JSON.stringify(body)]), { method: "POST", headers: {} }) as unknown as IncomingMessage
  let status = 0
  let out = ""
  const res = { writeHead: (s: number) => void (status = s), end: (t: string) => void (out = t) } as unknown as ServerResponse
  expect(await handleRoutineDefs(req, res, `/routine-defs/${encodeURIComponent(ref)}/enabled`, registrar)).toBe(true)
  return { status, body: JSON.parse(out) as { message?: string } }
}

/** The `v1:` fingerprint a consent stored before `v2:` holds for this inline routine (parsed as the card reader parses it). */
const v1Of = (frontmatter: Record<string, unknown>): string => legacyRoutineFingerprint(routineFrontmatterSchema.parse(frontmatter))

describe("the consent fingerprint is v2 and binds the trigger identity", () => {
  it("upgrades a stored v1 consent that still matches to v2, without switching the routine off", async () => {
    const f = agentSetup()
    const v1 = v1Of(routine("daily"))
    expect(v1).toMatch(/^v1:/)
    writeFileSync(f.agentConsentPath, JSON.stringify({ consent: { [NAME]: { fingerprint: v1, at: "2026-01-01T00:00:00.000Z" } }, revoked: {} }))
    const registrar = f.make()
    const r = await registrar.reconcile()
    expect(r.errors).toEqual([])
    expect(r.registered).toEqual([NAME])
    expect(f.cron.list()).toHaveLength(1)
    const listed = registrar.list()[0]!
    expect(listed.enabled).toBe(true)
    expect(listed.fingerprint).toMatch(/^v2:/)
    expect(listed.consentRevoked).toBeUndefined()
    // Rewritten in place, with the time of the original consent.
    expect(readConsent(f.agentConsentPath).consent[NAME]).toEqual({ fingerprint: listed.fingerprint, at: "2026-01-01T00:00:00.000Z" })
    const jobId = f.cron.list()[0]!.id
    const again = await f.make().reconcile()
    expect(again.removed).toEqual([])
    expect(f.cron.list().map(j => j.id)).toEqual([jobId])
  })

  it("still revokes a v1 consent whose routine really changed", async () => {
    const f = agentSetup([{ inline: routine("daily", { target: { tool: "pong" } }) }])
    writeFileSync(f.agentConsentPath, JSON.stringify({ consent: { [NAME]: { fingerprint: v1Of(routine("daily")), at: "" } }, revoked: {} }))
    const registrar = f.make()
    const r = await registrar.reconcile()
    expect(r.errors.some(e => e.error.includes(NAME) && e.error.includes("changed since it was switched on"))).toBe(true)
    expect(f.cron.list()).toEqual([])
    expect(registrar.list()[0]!.consentRevoked).toBeDefined()
    expect(readConsent(f.agentConsentPath).consent[NAME]).toBeUndefined()
  })

  it("compareConsent answers upgrade only for a v1 consent equal to the routine's v1 fingerprint", () => {
    expect(compareConsent("v1:a:-", "v2:b:-", "v1:a:-")).toBe("upgrade")
    expect(compareConsent("v1:a:-", "v2:b:-", "v1:c:-")).toBe("changed")
    expect(compareConsent("v1:a:x", "v2:b:unresolved", "v1:a:unresolved")).toBe("held")
    expect(compareConsent("v2:b:-", "v2:b:-", "v1:a:-")).toBe("same")
  })

  it("switches the routine off and removes its cron when the card changes its identity", async () => {
    const f = agentSetup()
    await f.registrar.setAppRoutineEnabled(NAME, true)
    expect(f.cron.list()).toHaveLength(1)
    const before = f.registrar.list()[0]!.fingerprint
    writeCard(f.workspace, [{ inline: routine("daily", { identity: { kind: "agent", id: "researcher" } }) }])
    const r = await f.registrar.reconcile()
    expect(r.errors.some(e => e.error.includes(NAME) && e.error.includes("its identity"))).toBe(true)
    expect(f.cron.list()).toEqual([])
    const listed = f.registrar.list()[0]!
    expect(listed.enabled).toBe(false)
    expect(listed.consentRevoked).toContain("changed since it was switched on")
    expect(listed.fingerprint).not.toBe(before)
  })

  it("refuses a stale v1 fingerprint passed to switch on (registrar)", async () => {
    const f = agentSetup()
    await f.registrar.reconcile()
    await expect(f.registrar.setAppRoutineEnabled(NAME, true, { fingerprint: v1Of(routine("daily")) })).rejects.toThrow(/fingerprint mismatch.*older fingerprint format/)
    expect(f.cron.list()).toEqual([])
    await f.registrar.setAppRoutineEnabled(NAME, true, { fingerprint: f.registrar.list()[0]!.fingerprint })
    expect(f.cron.list()).toHaveLength(1)
  })

  it("reports a fingerprint that is not v1: and not current as a plain mismatch, not as an older format", async () => {
    const f = agentSetup()
    await f.registrar.reconcile()
    const err = await f.registrar.setAppRoutineEnabled(NAME, true, { fingerprint: "foo" }).then(() => undefined, (e: unknown) => e as Error)
    expect(err?.message).toMatch(/fingerprint mismatch.*changed since you read it/)
    expect(err?.message).not.toMatch(/older fingerprint format/)
    expect(f.cron.list()).toEqual([])
  })

  it("refuses a stale v1 fingerprint through the routine_set_enabled tool", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js")
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
    const { registerRoutineSetEnabled } = await import("../routines/routine-set-enabled-tool.js")
    const f = agentSetup()
    await f.registrar.reconcile()
    const server = new McpServer({ name: "binding-test", version: "0.0.0" })
    registerRoutineSetEnabled(server, f.registrar)
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(b)
    const client = new Client({ name: "binding-test-client", version: "0.0.0" })
    await client.connect(a)
    const out = (await client.callTool({ name: "routine_set_enabled", arguments: { ref: NAME, enabled: true, fingerprint: v1Of(routine("daily")) } })) as { isError?: boolean; content?: Array<{ text?: string }> }
    expect(out.isError).toBe(true)
    expect(out.content?.[0]?.text).toMatch(/fingerprint mismatch/)
    expect(f.cron.list()).toEqual([])
  })

  it("refuses a stale v1 fingerprint on REST with 409", async () => {
    const f = agentSetup()
    await f.registrar.reconcile()
    const post = (body: unknown, registrar: RoutineRegistrar) => postEnabled(NAME, body, registrar)
    const stale = await post({ enabled: true, fingerprint: v1Of(routine("daily")) }, f.registrar)
    expect(stale.status).toBe(409)
    expect(stale.body.message).toMatch(/older fingerprint format/)
    expect(f.cron.list()).toEqual([])
    const ok = await post({ enabled: true, fingerprint: f.registrar.list()[0]!.fingerprint }, f.registrar)
    expect(ok.status).toBe(200)
    expect(f.cron.list()).toHaveLength(1)
  })
})

const HOST_ID = "@acme/batch-runner/nightly"

function appSetup(opts: { persist?: boolean; enabled?: boolean; dispatch?: (tool: string) => void } = {}) {
  const appDir = tmp()
  const workspace = tmp()
  const state = tmp()
  const file = join(appDir, ".agentproto", "routines", "nightly", "ROUTINE.md")
  const wfPath = join(appDir, ".agentproto", "workflows", "nightly-report", "WORKFLOW.md")
  const writeRoutine = (extra: Record<string, unknown> = {}) => write(file, routine("nightly", { target: { workflow: { ref: "nightly-report" } }, ...extra }))
  writeRoutine()
  write(wfPath, { schema: "workflow/v1", id: "nightly-report", description: "v1" })
  const source: AppRoutineSource = { appId: "@acme/batch-runner", id: "nightly", file, appDir, workflows: [{ id: "nightly-report", path: wfPath }] }
  const installed: AppRoutineSource[] = [source]
  const appsThrow = { value: false }
  const enabledState = new Map<string, boolean>(opts.enabled ? [[HOST_ID, true]] : [])
  const cron = fakeCron()
  const agentConsentPath = join(state, "routine-consent.json")
  const make = () =>
    createRoutineRegistrar({
      workspace,
      cronScheduler: cron,
      dispatchTool: async (tool: string) => (opts.dispatch?.(tool), { content: [{ text: "ok" }] }),
      appRoutines: () => {
        if (appsThrow.value) throw new Error("apps not readable")
        return installed
      },
      appRoutineEnabled: id => enabledState.get(id) === true,
      ...(opts.persist === false ? {} : { persistAppRoutineEnabled: (id: string, on: boolean) => (enabledState.set(id, on), true) }),
      agentConsentPath,
    })
  const existsConsent = (): boolean => existsSync(agentConsentPath) && readConsent(agentConsentPath).consent[HOST_ID] !== undefined
  return { appDir, file, wfPath, source, writeRoutine, enabledState, cron, agentConsentPath, installed, appsThrow, existsConsent, make, registrar: make() }
}

describe("an app routine switched on is bound to what it was switched on for", () => {
  const changes: Array<[string, (f: ReturnType<typeof appSetup>) => void]> = [
    ["schedule", f => void f.writeRoutine({ schedule: { kind: "cron", cron: "0 5 * * *" } })],
    ["target", f => void f.writeRoutine({ target: { tool: "ping" } })],
    ["identity", f => void f.writeRoutine({ identity: { kind: "agent", id: "researcher" } })],
    ["workflow file", f => void write(f.wfPath, { schema: "workflow/v1", id: "nightly-report", description: "v2" })],
  ]
  it.each(changes)("an app update that changes its %s switches it off and removes its cron", async (_what, change) => {
    const f = appSetup()
    await f.registrar.setAppRoutineEnabled(HOST_ID, true)
    expect(f.cron.list().map(j => j.label)).toEqual([`routine:${HOST_ID}`])
    expect(f.registrar.list()[0]!.fingerprint).toMatch(/^v2:/)
    change(f)
    const r = await f.registrar.reconcile()
    expect(r.errors.some(e => e.error.includes(`app routine '${HOST_ID}' switched off`))).toBe(true)
    expect(f.cron.list()).toEqual([])
    const listed = f.registrar.list()[0]!
    expect(listed.enabled).toBe(false)
    expect(listed.consentRevoked).toContain("changed since it was switched on")
    expect(f.enabledState.get(HOST_ID)).toBe(false)
    // Still off later and after a restart; switched on again, it runs the new version.
    await f.make().reconcile()
    expect(f.cron.list()).toEqual([])
    await f.registrar.setAppRoutineEnabled(HOST_ID, true)
    expect(f.cron.list()).toHaveLength(1)
    expect(f.registrar.list()[0]!.consentRevoked).toBeUndefined()
  })

  it("keeps an unchanged app routine running, with the same cron", async () => {
    const f = appSetup()
    await f.registrar.setAppRoutineEnabled(HOST_ID, true)
    const jobId = f.cron.list()[0]!.id
    write(f.file, routine("nightly", { description: "reworded", target: { workflow: { ref: "nightly-report" } } }))
    const r = await f.registrar.reconcile()
    expect(r.errors).toEqual([])
    expect(r.removed).toEqual([])
    await f.make().reconcile()
    expect(f.cron.list().map(j => j.id)).toEqual([jobId])
  })

  it("binds an app consent stored without a fingerprint on the next reconcile, without switching it off", async () => {
    const f = appSetup({ enabled: true })
    const r = await f.registrar.reconcile()
    expect(r.registered).toEqual([HOST_ID])
    const fingerprint = f.registrar.list()[0]!.fingerprint
    expect(fingerprint).toMatch(/^v2:/)
    expect(readConsent(f.agentConsentPath).consent[HOST_ID]?.fingerprint).toBe(fingerprint)
    const jobId = f.cron.list()[0]!.id
    expect((await f.make().reconcile()).removed).toEqual([])
    expect(f.cron.list().map(j => j.id)).toEqual([jobId])
  })

  it("stays off after a change even when the host cannot persist the switch", async () => {
    const f = appSetup({ enabled: true, persist: false })
    await f.registrar.reconcile()
    expect(f.cron.list()).toHaveLength(1)
    f.writeRoutine({ target: { tool: "ping" } })
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    await f.registrar.reconcile()
    await f.make().reconcile()
    expect(f.cron.list()).toEqual([])
  })

  it("is not on from enabled: true in its file, and switching it off is not consent either", async () => {
    const f = appSetup()
    f.writeRoutine({ enabled: true })
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    await f.registrar.setAppRoutineEnabled(HOST_ID, false)
    expect(f.cron.list()).toEqual([])
    expect(f.registrar.list()[0]!.enabled).toBe(false)
    expect(f.existsConsent()).toBe(false)
  })

  it("refuses to switch on an app routine whose target does not resolve, or whose file cannot be read, even with a fingerprint", async () => {
    const f = appSetup()
    f.writeRoutine({ target: { workflow: { ref: "not-bundled" } } })
    await f.registrar.reconcile()
    const seen = f.registrar.list()[0]!.fingerprint!
    expect(seen).toMatch(/:unresolved$/)
    await expect(f.registrar.setAppRoutineEnabled(HOST_ID, true)).rejects.toThrow(/its target does not resolve/)
    await expect(f.registrar.setAppRoutineEnabled(HOST_ID, true, { fingerprint: seen })).rejects.toThrow(/its target does not resolve/)
    writeFileSync(f.file, "not a routine")
    await expect(f.registrar.setAppRoutineEnabled(HOST_ID, true, { fingerprint: seen })).rejects.toMatchObject({ code: "ROUTINE_INVALID" })
    expect(f.enabledState.get(HOST_ID)).toBeUndefined()
    expect(f.existsConsent()).toBe(false)
    // The file comes back with a target that resolves: still off, nothing was bound meanwhile.
    f.writeRoutine()
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
  })

  it("the tool and REST refuse those too (422 for a target that does not resolve, 400 for an invalid routine file)", async () => {
    const f = appSetup()
    f.writeRoutine({ target: { workflow: { ref: "not-bundled" } } })
    await f.registrar.reconcile()
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js")
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
    const { registerRoutineSetEnabled } = await import("../routines/routine-set-enabled-tool.js")
    const server = new McpServer({ name: "binding-app-test", version: "0.0.0" })
    registerRoutineSetEnabled(server, f.registrar)
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(b)
    const client = new Client({ name: "binding-app-test-client", version: "0.0.0" })
    await client.connect(a)
    const call = async () => (await client.callTool({ name: "routine_set_enabled", arguments: { ref: HOST_ID, enabled: true } })) as { isError?: boolean; content?: Array<{ text?: string }> }
    const unresolved = await call()
    expect(unresolved.isError).toBe(true)
    expect(JSON.parse(unresolved.content?.[0]?.text ?? "{}")).toMatchObject({ error: "ROUTINE_UNRESOLVED" })
    expect((await postEnabled(HOST_ID, { enabled: true }, f.registrar)).status).toBe(422)
    writeFileSync(f.file, "not a routine")
    const unreadable = await call()
    expect(unreadable.isError).toBe(true)
    expect(JSON.parse(unreadable.content?.[0]?.text ?? "{}")).toMatchObject({ error: "ROUTINE_INVALID" })
    expect((await postEnabled(HOST_ID, { enabled: true }, f.registrar)).status).toBe(400)
    expect(f.enabledState.get(HOST_ID)).toBeUndefined()
    expect(f.cron.list()).toEqual([])
  })

  it("refuses to trigger an app routine that is off or was revoked, and fires one that is on", async () => {
    const calls: string[] = []
    const f = appSetup({ dispatch: tool => void calls.push(tool) })
    await expect(f.registrar.trigger(HOST_ID)).rejects.toThrow(/app routine that is switched off/)
    await f.registrar.setAppRoutineEnabled(HOST_ID, true)
    expect((await f.registrar.trigger(HOST_ID)).ok).toBe(true)
    f.writeRoutine({ target: { tool: "ping" } })
    await expect(f.registrar.trigger(HOST_ID)).rejects.toThrow(/app routine that is switched off/)
    await f.registrar.reconcile()
    await expect(f.registrar.trigger(HOST_ID)).rejects.toThrow(/app routine that is switched off/)
    expect(calls).toEqual(["workflow_run_file"])
  })

  it("forgets the consent and the revoked entry of an uninstalled app's routine", async () => {
    const f = appSetup()
    await f.registrar.setAppRoutineEnabled(HOST_ID, true)
    f.writeRoutine({ target: { tool: "ping" } })
    await f.registrar.reconcile()
    expect(readConsent(f.agentConsentPath).revoked[HOST_ID]).toBeDefined()
    f.installed.length = 0
    await f.registrar.reconcile()
    expect(readConsent(f.agentConsentPath)).toEqual({ consent: {}, revoked: {} })
  })

  it("keeps the binding of a routine dropped by the app while still switched on: re-added changed, it is revoked", async () => {
    const f = appSetup()
    await f.registrar.setAppRoutineEnabled(HOST_ID, true)
    expect(f.cron.list()).toHaveLength(1)
    f.installed.length = 0
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    expect(f.enabledState.get(HOST_ID)).toBe(true)
    expect(readConsent(f.agentConsentPath).consent[HOST_ID]).toBeDefined()
    f.writeRoutine({ target: { tool: "ping" } })
    f.installed.push(f.source)
    const r = await f.registrar.reconcile()
    expect(r.errors.some(e => e.error.includes(`app routine '${HOST_ID}' switched off`))).toBe(true)
    expect(f.cron.list()).toEqual([])
    expect(f.registrar.list()[0]!.enabled).toBe(false)
    expect(f.registrar.list()[0]!.consentRevoked).toContain("changed since it was switched on")
    expect(f.enabledState.get(HOST_ID)).toBe(false)
  })

  it("a routine dropped while switched on and re-added unchanged keeps running", async () => {
    const f = appSetup()
    await f.registrar.setAppRoutineEnabled(HOST_ID, true)
    f.installed.length = 0
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    f.installed.push(f.source)
    const r = await f.registrar.reconcile()
    expect(r.errors).toEqual([])
    expect(r.registered).toEqual([HOST_ID])
    expect(f.cron.list()).toHaveLength(1)
  })

  it("keeps an older app switch-on off when its target does not resolve, and does not bind what it resolves to later", async () => {
    const f = appSetup({ enabled: true })
    f.writeRoutine({ target: { workflow: { ref: "not-bundled" } } })
    const r = await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    expect(r.skipped).toEqual([{ id: HOST_ID, reason: expect.stringContaining("waiting for a person to switch it on") }])
    const listed = f.registrar.list()[0]!
    expect(listed.enabled).toBe(false)
    expect(listed.consentRevoked).toContain("its target did not resolve")
    // The target resolves now: still off, nothing was bound.
    f.writeRoutine()
    await f.registrar.reconcile()
    await f.make().reconcile()
    expect(f.cron.list()).toEqual([])
    expect(f.existsConsent()).toBe(false)
    await expect(f.registrar.trigger(HOST_ID)).rejects.toThrow(/switched off/)
    // A person switches it on: it runs what they saw.
    await f.registrar.setAppRoutineEnabled(HOST_ID, true, { fingerprint: f.registrar.list()[0]!.fingerprint })
    expect(f.cron.list()).toHaveLength(1)
  })

  it("keeps them while the app list cannot be read", async () => {
    const f = appSetup()
    await f.registrar.setAppRoutineEnabled(HOST_ID, true)
    f.appsThrow.value = true
    await f.registrar.reconcile()
    expect(readConsent(f.agentConsentPath).consent[HOST_ID]).toBeDefined()
  })

  it("refuses a stale fingerprint when switching an app routine on", async () => {
    const f = appSetup()
    await f.registrar.reconcile()
    const seen = f.registrar.list()[0]!.fingerprint!
    f.writeRoutine({ target: { tool: "ping" } })
    await expect(f.registrar.setAppRoutineEnabled(HOST_ID, true, { fingerprint: seen })).rejects.toThrow(/fingerprint mismatch/)
    expect(f.enabledState.get(HOST_ID)).toBeUndefined()
    expect(f.cron.list()).toEqual([])
  })
})

describe("enabled: false in the routine file pauses it and keeps the consent", () => {
  it("an agent routine: the cron goes, the consent stays, and writing it back restores the cron", async () => {
    const f = agentSetup()
    await f.registrar.setAppRoutineEnabled(NAME, true)
    const fingerprint = f.registrar.list()[0]!.fingerprint
    writeCard(f.workspace, [{ inline: routine("daily", { enabled: false }) }])
    const off = await f.registrar.reconcile()
    expect(off.errors).toEqual([])
    expect(off.skipped).toEqual([{ id: NAME, reason: "enabled: false in its file (the consent is kept)" }])
    expect(f.cron.list()).toEqual([])
    const listed = f.registrar.list()[0]!
    expect(listed.enabled).toBe(false)
    expect(listed.consentRevoked).toBeUndefined()
    expect(listed.fingerprint).toBe(fingerprint)
    expect(listed.pausedByFile).toBe(true)
    expect(readConsent(f.agentConsentPath).consent[NAME]?.fingerprint).toBe(fingerprint)
    // `enabled: true` back runs the same consent, with no new switch-on.
    writeCard(f.workspace, [{ inline: routine("daily", { enabled: true }) }])
    expect((await f.registrar.reconcile()).registered).toEqual([NAME])
    expect(f.cron.list()).toHaveLength(1)
    // Removing the field does too.
    writeCard(f.workspace, [{ inline: routine("daily", { enabled: false }) }])
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    writeCard(f.workspace, [{ inline: routine("daily") }])
    await f.make().reconcile()
    expect(f.cron.list()).toHaveLength(1)
  })

  it("an app routine: the same pause, and the app's switch stays on", async () => {
    const f = appSetup()
    await f.registrar.setAppRoutineEnabled(HOST_ID, true)
    const fingerprint = f.registrar.list()[0]!.fingerprint
    f.writeRoutine({ enabled: false })
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    expect(f.enabledState.get(HOST_ID)).toBe(true)
    expect(f.registrar.list()[0]!.fingerprint).toBe(fingerprint)
    expect(f.registrar.list()[0]!.consentRevoked).toBeUndefined()
    expect(f.registrar.list()[0]!.pausedByFile).toBe(true)
    const { projectRoutineCompact } = await import("../routines/routine-list.js")
    expect(projectRoutineCompact(f.registrar.list()[0]!)).toMatchObject({ enabled: false, pausedByFile: true })
    f.writeRoutine()
    await f.registrar.reconcile()
    expect(f.cron.list()).toHaveLength(1)
    expect(f.registrar.list()[0]!.pausedByFile).toBeUndefined()
  })

  it("a paused routine that changes meanwhile is still revoked", async () => {
    const f = agentSetup()
    await f.registrar.setAppRoutineEnabled(NAME, true)
    writeCard(f.workspace, [{ inline: routine("daily", { enabled: false, target: { tool: "pong" } }) }])
    await f.registrar.reconcile()
    writeCard(f.workspace, [{ inline: routine("daily", { target: { tool: "pong" } }) }])
    await f.registrar.reconcile()
    expect(f.cron.list()).toEqual([])
    expect(f.registrar.list()[0]!.consentRevoked).toBeDefined()
  })
})

describe("a card entry { ref: \"./…\" } is a path", () => {
  it("reads { ref: './x', file: '' } as the path, and keeps { ref: '/abs' } and { ref: '../x' } as registry refs", async () => {
    const workspace = tmp()
    const cardDir = join(workspace, ".agents", "coach")
    write(join(cardDir, "a.md"), routine("from-ref"))
    write(join(workspace, ".agents", "x.md"), routine("parent"))
    writeCard(workspace, [{ ref: "./a.md", file: "" }, { ref: join(cardDir, "a.md") }, { ref: "../x.md" }])
    const registrar = createRoutineRegistrar({ workspace, cronScheduler: fakeCron(), dispatchTool: async () => ({}), agentRoutines: createAgentRoutineReader({ workspace }) })
    const r = await registrar.reconcile()
    expect(registrar.list().map(x => x.id)).toEqual(["agent:coach/from-ref"])
    expect(r.errors.filter(e => e.error.includes("routine_ref_unresolvable"))).toHaveLength(2)
  })

  it("resolves { ref: './x' } like './x', for a routine and for a workflow", async () => {
    const workspace = tmp()
    const cardDir = join(workspace, ".agents", "coach")
    write(join(cardDir, "routines", "a.md"), routine("from-ref"))
    write(join(cardDir, "routines", "b.md"), routine("from-string"))
    write(join(cardDir, "wf", "WORKFLOW.md"), { schema: "workflow/v1", id: "report", description: "report" })
    write(join(cardDir, "routines", "c.md"), routine("runs-report", { target: { workflow: { ref: "report" } } }))
    writeCard(workspace, [{ ref: "./routines/a.md" }, "./routines/b.md", { ref: "./routines/c.md" }], [{ ref: "./wf" }])
    const registrar = createRoutineRegistrar({ workspace, cronScheduler: fakeCron(), dispatchTool: async () => ({}), agentRoutines: createAgentRoutineReader({ workspace }) })
    const r = await registrar.reconcile()
    expect(r.errors).toEqual([])
    const listed = registrar.list()
    expect(listed.map(x => x.id).sort()).toEqual(["agent:coach/from-ref", "agent:coach/from-string", "agent:coach/runs-report"])
    expect(listed.find(x => x.id === "agent:coach/runs-report")!.fingerprint).not.toMatch(/:unresolved$/)
  })

  it("refuses { ref: './../outside' } and a symlink out of the card's folder", async () => {
    const workspace = tmp()
    const cardDir = join(workspace, ".agents", "coach")
    const outside = tmp()
    write(join(cardDir, "..", "outside.md"), routine("outside"))
    write(join(outside, "ROUTINE.md"), routine("escaped"))
    mkdirSync(cardDir, { recursive: true })
    symlinkSync(join(outside, "ROUTINE.md"), join(cardDir, "link.md"))
    write(join(outside, "WORKFLOW.md"), { schema: "workflow/v1", id: "escaped-wf", description: "x" })
    symlinkSync(join(outside, "WORKFLOW.md"), join(cardDir, "wf-link.md"))
    write(join(cardDir, "ok.md"), routine("ok"))
    writeCard(workspace, [{ ref: "./../outside.md" }, { ref: "./link.md" }, { ref: "./ok.md" }], [{ ref: "./../outside.md" }, { ref: "./wf-link.md" }])
    const registrar = createRoutineRegistrar({ workspace, cronScheduler: fakeCron(), dispatchTool: async () => ({}), agentRoutines: createAgentRoutineReader({ workspace }) })
    const r = await registrar.reconcile()
    expect(registrar.list().map(x => x.id)).toEqual(["agent:coach/ok"])
    const leaves = r.errors.filter(e => e.error.includes("leaves the card's folder"))
    expect(leaves).toHaveLength(4)
    expect(r.errors.some(e => e.error.includes("routine_ref_unresolvable"))).toBe(false)
  })
})
