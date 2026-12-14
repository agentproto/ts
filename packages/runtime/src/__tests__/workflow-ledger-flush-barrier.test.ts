/**
 * The app-ledger write barrier (regression for the flaky
 * `app-boundary-workflow.test.ts` ENOTEMPTY on `apps/<app>/data/state`).
 *
 * The runner's app-ledger appends are a SEPARATE async chain from the run
 * files, and by design (#2259) a run's terminal status is set and persisted
 * BEFORE that chain is drained, and `flush()` never waits on it. A caller
 * that observes a terminal status (a test cleanup, a shutdown path) can
 * therefore still be racing the last `mkdir`/`open` into the app's
 * `data/state` dir, which is exactly the intermittent `ENOTEMPTY` on
 * `rmSync` of that dir. `flushAppLedgers()` is the barrier such a caller
 * awaits.
 *
 * These tests are DETERMINISTIC: the ledger write is held behind a gate, so
 * the in-flight append provably outlives the terminal status, and
 * `flushAppLedgers()` must not resolve until it has landed.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import { createAppRegistry } from "../apps/registry.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { SessionDescriptor, SessionsRegistry } from "../sessions/sessions.js"
import { createWorkflowRunner } from "../orchestration/workflow-runner.js"

/** The gate: every ledger append parks here until the test releases it. */
const gate = vi.hoisted(() => {
  const g = { promise: Promise.resolve(), release: () => {}, started: 0, finished: 0 }
  return g
})

vi.mock("../apps/state.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../apps/state.js")>()
  return {
    ...actual,
    appendAppStateEvent: async (
      app: Parameters<typeof actual.appendAppStateEvent>[0],
      input: Parameters<typeof actual.appendAppStateEvent>[1],
    ) => {
      gate.started += 1
      // Simulated slow ledger write: the append is in flight (and has NOT
      // yet created `data/state`) while the run already reports terminal.
      await gate.promise
      try {
        return await actual.appendAppStateEvent(app, input)
      } finally {
        gate.finished += 1
      }
    },
  }
})

let tmp: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "ledger-flush-barrier-"))
  gate.started = 0
  gate.finished = 0
  gate.promise = new Promise<void>(r => {
    gate.release = r
  })
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function writeApp(appDir: string, workflowId: string): string {
  mkdirSync(join(appDir, ".agentproto", "workflows", workflowId), { recursive: true })
  writeFileSync(
    join(appDir, "entry.mjs"),
    `export default {
      name: "T", id: "${workflowId}", description: "d", version: "0.1.0", inputs: {}, outputs: {},
      steps: [{ id: "extract", kind: "agent", adapter: "mock", prompt: () => "go" }]
    }`,
  )
  const path = join(appDir, ".agentproto", "workflows", workflowId, "WORKFLOW.md")
  writeFileSync(
    path,
    `---
name: T
id: ${workflowId}
description: d
version: 0.1.0
entry: ../../../entry.mjs
inputs: {}
outputs: {}
steps:
  - id: extract
    kind: agent
---
`,
  )
  return path
}

/** `hang`: the step's agent turn never ends on its own. */
function fixture(opts: { hang?: boolean } = {}) {
  const bus = createSessionEventBus()
  const startSession = vi.fn(async () => ({
    sessionId: "adapter_1",
    send: async function* () {},
    cancel: async () => {},
    close: async () => {},
  }))
  const resolveAgentAdapter: AgentAdapterResolver = vi.fn(async () => ({
    startSession,
    commandPreview: "mock",
  }))
  const descriptors = new Map<string, SessionDescriptor>()
  const registry = {
    spawnAgent: vi.fn((input: { cwd?: string; meta?: Record<string, string> }) => {
      const id = `sess_${descriptors.size}`
      descriptors.set(id, {
        id,
        kind: "agent-cli",
        workspaceSlug: "test",
        command: "mock",
        pid: null,
        status: "running",
        startedAt: new Date().toISOString(),
        cwd: input.cwd,
        ...(input.meta ? { meta: input.meta } : {}),
      } as SessionDescriptor)
      return descriptors.get(id)!
    }),
    sendPrompt: vi.fn(async (sessionId: string) => {
      if (opts.hang) return
      bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
    }),
    get: vi.fn((id: string) => descriptors.get(id)),
    kill: vi.fn(),
    archiveSession: vi.fn(),
  } as unknown as SessionsRegistry
  return { bus, registry, resolveAgentAdapter }
}

function appRunner(fx: ReturnType<typeof fixture>) {
  const appDir = join(tmp, "apps", "yt")
  const path = writeApp(appDir, "transcribe")
  const appRegistry = createAppRegistry()
  appRegistry.upsertApp({
    appId: "@test/yt",
    dir: appDir,
    dataDir: join(appDir, "data"),
    agents: [],
    workflows: [{ id: "transcribe", path }],
    unvalidatedAgentTools: [],
  })
  const runner = createWorkflowRunner({
    registry: fx.registry,
    sessionEvents: fx.bus,
    resolveAgentAdapter: fx.resolveAgentAdapter,
    compileWorkflow: handle => compileWorkflow(handle, { tools: {}, candidates: [] }),
    appRegistry,
    persist: true,
    persistPath: join(tmp, "runs.json"),
    runsRoot: join(tmp, "runs"),
  })
  return { runner, appDir, path }
}

const terminal = new Set(["done", "failed", "cancelled"])

async function waitTerminal(runner: ReturnType<typeof createWorkflowRunner>, runId: string) {
  let s = runner.status(runId)
  for (let i = 0; i < 300 && s && !terminal.has(s.status); i++) {
    await new Promise(r => setTimeout(r, 10))
    s = runner.status(runId)
  }
  return s
}

/** Resolves to true when `p` settles within `ms`. */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let settled = false
  void p.then(() => {
    settled = true
  })
  await new Promise(r => setTimeout(r, ms))
  return settled
}

describe("workflow runner: app-ledger write barrier", () => {
  it("flushAppLedgers() does not resolve while a done run's app-ledger append is still in flight", async () => {
    const { runner, appDir, path } = appRunner(fixture())
    const run = await runner.startFromFile({ path })

    // The run reaches `done` while its ledger append is held (#2259 order:
    // terminal status first, ledger drain after), and `flush()` resolves.
    const done = await waitTerminal(runner, run.runId)
    expect(done?.status).toBe("done")
    expect(gate.started).toBeGreaterThan(0)
    expect(gate.finished).toBe(0)
    await runner.flush()

    // The barrier: `flushAppLedgers()` must NOT resolve while it is pending.
    const flushed = runner.flushAppLedgers()
    expect(await settlesWithin(flushed, 50)).toBe(false)

    gate.release()
    await flushed
    expect(gate.finished).toBe(gate.started)
    expect(existsSync(join(appDir, "data", "state"))).toBe(true)

    // Cleanup is now safe: no pending write can recreate the dir under it.
    expect(() => rmSync(tmp, { recursive: true, force: true })).not.toThrow()
  })

  it("flushAppLedgers() also waits for a cancelled run's in-flight app-ledger append", async () => {
    const { runner, path } = appRunner(fixture({ hang: true }))
    const run = await runner.startFromFile({ path })
    for (let i = 0; i < 300 && gate.started === 0; i++) await new Promise(r => setTimeout(r, 10))
    expect(gate.started).toBeGreaterThan(0)

    runner.cancel(run.runId)
    expect(runner.status(run.runId)?.status).toBe("cancelled")

    const flushed = runner.flushAppLedgers()
    expect(await settlesWithin(flushed, 50)).toBe(false)
    gate.release()
    await flushed
    expect(gate.finished).toBe(gate.started)
  })
})
