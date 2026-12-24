/**
 * The sessions behind a run are written with the run and read back when it is retried or resumed. Made-up sessions and grants.
 */

import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { RunLauncher } from "@agentproto/run"
import type { RuntimeWorkflow } from "@agentproto/workflow-runtime"
import { createWorkflowRunner } from "../workflow-runner.js"
import { createSessionEventBus } from "../../sessions/event-bus.js"
import { createSessionsRegistry, type AgentSessionLike } from "../../sessions/sessions.js"
import { callerFields } from "../run-launchers.js"
import { runWithProof } from "../../operator-proof/context.js"

const deny = (tool: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: `agentproto/${tool}` }] })
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const session = (): AgentSessionLike => ({ sessionId: "acp", async *send() {}, async cancel() {}, async close() {} }) as AgentSessionLike

function boot() {
  const dir = mkdtempSync(join(tmpdir(), "agp-run-launchers-"))
  dirs.push(dir)
  const path = join(dir, "WORKFLOW.md")
  writeFileSync(path, "---\nname: Probe\nid: probe\ndescription: A step that fails.\nversion: 0.1.0\ninputs: {}\noutputs: {}\nsteps:\n  - id: s\n    kind: approval\n    prompt: Go?\n    approvers: []\n---\n", "utf8")
  const bus = createSessionEventBus()
  const registry = createSessionsRegistry({ sessionEvents: bus, persist: false })
  const seen: Array<readonly RunLauncher[] | undefined> = []
  const runner = createWorkflowRunner({
    registry, sessionEvents: bus, resolveAgentAdapter: vi.fn(async () => null) as never,
    compileWorkflow: async (handle, _path, launchers): Promise<RuntimeWorkflow> => {
      seen.push(launchers)
      return { id: handle.id, steps: [{ kind: "transform" as const, id: "boom", compute: () => { throw new Error("boom") } }] }
    },
  })
  const spawn = (extra: Record<string, unknown> = {}) => registry.spawnAgent({ workspaceSlug: "default", cwd: dir, agentSession: session(), adapterSlug: "mock", ...extra }).id
  const settle = async (runId: string) => { for (let i = 0; i < 100 && ["running", "queued"].includes(runner.status(runId)?.status ?? "running"); i++) await new Promise(r => setTimeout(r, 20)) }
  return { runner, registry, path, seen, spawn, settle }
}

describe("the launchers of a run", () => {
  it("are written when a session starts a run, with the refusals it carried then", async () => {
    const b = boot()
    const s = b.spawn({ toolDenyGrants: [deny("config_set")] })
    const run = await b.runner.startFromFile({ path: b.path, callerSessionId: s })
    await b.settle(run.runId)
    expect(b.seen[0]).toEqual([{ sessionId: s, proved: false, denyGrants: [deny("config_set")] }])
    expect(b.runner.status(run.runId)).toMatchObject({ callerSessionId: s, launchers: [{ sessionId: s, denyGrants: [deny("config_set")] }] })
    b.registry.shutdown()
  })
  it("note whether the daemon proved the session at launch, or it was only told", async () => {
    const b = boot()
    const s = b.spawn()
    const proved = await runWithProof({ current: () => ({ kind: "session", sessionId: s }) }, () => b.runner.startFromFile({ path: b.path, callerSessionId: s }))
    const declared = await runWithProof({ current: () => ({ kind: "anonymous" }) }, () => b.runner.startFromFile({ path: b.path, callerSessionId: s }))
    const other = await runWithProof({ current: () => ({ kind: "session", sessionId: "sess_other" }) }, () => b.runner.startFromFile({ path: b.path, callerSessionId: s }))
    await Promise.all([proved, declared, other].map(r => b.settle(r.runId)))
    expect(b.runner.status(proved.runId)?.launchers?.map(l => l.proved)).toEqual([true])
    expect(b.runner.status(declared.runId)?.launchers?.map(l => l.proved)).toEqual([false])
    expect(b.runner.status(other.runId)?.launchers?.map(l => l.proved)).toEqual([false])
    b.registry.shutdown()
  })
  it("a run no session started has none, and compiles as before", async () => {
    const b = boot()
    const run = await b.runner.startFromFile({ path: b.path })
    await b.settle(run.runId)
    expect(b.seen[0] ?? []).toEqual([])
    expect(b.runner.status(run.runId)).not.toHaveProperty("launchers")
    b.registry.shutdown()
  })
  it("are read back by a retry with no session (a resume), even when the first session is gone", async () => {
    const b = boot()
    const s = b.spawn({ toolDenyGrants: [deny("config_set")] })
    const run = await b.runner.startFromFile({ path: b.path, callerSessionId: s })
    await b.settle(run.runId)
    b.registry.shutdown() // the session is gone with the registry's runtime; the run keeps what it wrote
    const retried = await b.runner.retry(run.runId)
    expect(retried.ok).toBe(true)
    expect(b.seen[1]).toEqual([{ sessionId: s, proved: false, denyGrants: [deny("config_set")] }])
    expect(retried.ok && b.runner.status(retried.run.runId)).toMatchObject({ callerSessionId: s, launchers: [{ sessionId: s }] })
  })
  it("a retry by another session adds it after the first, once; the session told of the run is the one that retried", async () => {
    const b = boot()
    const first = b.spawn({ toolDenyGrants: [deny("config_set")] })
    const second = b.spawn()
    const run = await b.runner.startFromFile({ path: b.path, callerSessionId: first })
    await b.settle(run.runId)
    const retried = await b.runner.retry(run.runId, { callerSessionId: second })
    expect(retried.ok).toBe(true)
    expect(b.seen[1]?.map(l => l.sessionId)).toEqual([first, second])
    if (!retried.ok) return
    await b.settle(retried.run.runId)
    expect(b.runner.status(retried.run.runId)).toMatchObject({ callerSessionId: second })
    const again = await b.runner.retry(retried.run.runId, { callerSessionId: second })
    expect(again.ok && b.seen[2]?.map(l => l.sessionId)).toEqual([first, second])
    b.registry.shutdown()
  })
  it("a run written before launchers existed is read from its caller", () => {
    const b = boot()
    const s = b.spawn({ toolDenyGrants: [deny("config_set")] })
    expect(callerFields(b.registry, undefined, s, undefined)).toEqual({ callerSessionId: s, launchers: [{ sessionId: s, proved: false, denyGrants: [deny("config_set")] }] })
    b.registry.shutdown()
  })
})
