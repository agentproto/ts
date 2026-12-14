import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { defineTool } from "@agentproto/tool"
import { defineDriver, implementTool } from "@agentproto/driver"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import { createWorkflowRunner } from "../orchestration/workflow-runner.js"
import { runStoreDir, runFilePath, readRunFull } from "@agentproto/run"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createAppRegistry } from "../apps/registry.js"
import type { SessionsRegistry, SessionDescriptor } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

// Optional gate so a test can hold a runner's async persist open and prove
// `dispose()` drains it before teardown deletes the persist directory.
const writeGate = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined }))
vi.mock("@agentproto/run", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@agentproto/run")>()
  return {
    ...actual,
    writeFileAtomic: async (...args: Parameters<typeof actual.writeFileAtomic>) => {
      if (writeGate.wait) await writeGate.wait
      return actual.writeFileAtomic(...args)
    },
  }
})

// ── Minimal mock registry ─────────────────────────────────────────────

function makeMockRegistry(overrides: Partial<SessionsRegistry> = {}): SessionsRegistry {
  const descriptors = new Map<string, SessionDescriptor>()

  const baseDesc = (id: string): SessionDescriptor => ({
    id,
    kind: "agent-cli",
    workspaceSlug: "test",
    command: "mock",
    pid: null,
    status: "running",
    startedAt: new Date().toISOString(),
  })

  return {
    spawn: vi.fn(),
    register: vi.fn(),
    spawnAgent: vi.fn((input) => {
      const id = `sess_${Math.random().toString(36).slice(2, 6)}`
      const desc = { ...baseDesc(id), cwd: input.cwd }
      descriptors.set(id, desc)
      return desc
    }),
    spawnPty: vi.fn(),
    sendPrompt: vi.fn(async () => {}),
    enqueuePrompt: vi.fn(),
    list: vi.fn(() => []),
    get: vi.fn((id) => descriptors.get(id)),
    attach: vi.fn(() => null),
    attachPty: vi.fn(() => null),
    findByIdOrName: vi.fn((q) => descriptors.get(q)),
    writeTerminalInput: vi.fn(() => false),
    readTerminalOutput: vi.fn(async () => ({ lines: [], nextCursor: 0 })),
    tailLines: vi.fn(async () => ({ lines: [], nextCursor: 0, skipped: 0 })),
    kill: vi.fn(),
    forget: vi.fn(),
    shutdown: vi.fn(),
    ...overrides,
  } as unknown as SessionsRegistry
}

function makeMockAdapter(): AgentAdapterResolver {
  return vi.fn(async (_slug: string) => ({
    startSession: async ({ cwd }: { cwd: string }) => ({
      sessionId: `adapter_${Math.random().toString(36).slice(2, 6)}`,
      send: async function* () {},
      cancel: async () => {},
      close: async () => {},
    }),
    commandPreview: "mock-adapter",
  }))
}

function waitNextTick(): Promise<void> {
  return new Promise(res => setTimeout(res, 0))
}

// Suites that persist to a temp dir register their runners here so teardown
// can drain every queued write before removing it.
let trackedRunners: ReturnType<typeof createWorkflowRunner>[] | undefined
function createRunner(opts: Parameters<typeof createWorkflowRunner>[0]): ReturnType<typeof createWorkflowRunner> {
  const runner = createWorkflowRunner(opts)
  trackedRunners?.push(runner)
  return runner
}

// ── Tests ─────────────────────────────────────────────────────────────

describe("WorkflowRunner", () => {
  it("start() returns immediately with status=running", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
    })

    const run = await runner.start({
      workflowId: "test",
      stages: [{ steps: [{ label: "step1", adapter: "mock" }] }],
    })

    expect(run.status).toBe("running")
    expect(run.runId).toMatch(/^wfrun_/)
  })

  it("runs all steps within a stage concurrently (barrier waits for both)", async () => {
    const bus = createSessionEventBus()
    const spawnedIds: string[] = []
    const registry = makeMockRegistry({
      spawnAgent: vi.fn((input) => {
        const id = `sess_${spawnedIds.length}`
        spawnedIds.push(id)
        return {
          id,
          kind: "agent-cli" as const,
          workspaceSlug: "test",
          command: "mock",
          pid: null,
          status: "running" as const,
          startedAt: new Date().toISOString(),
          cwd: input.cwd,
        }
      }),
      sendPrompt: vi.fn(async (sessionId: string) => {
        // Fire turn-end asynchronously (next tick) for both sessions.
        setTimeout(() => bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" }), 5)
      }),
      get: vi.fn((id) =>
        spawnedIds.includes(id)
          ? { id, kind: "agent-cli" as const, workspaceSlug: "test", command: "mock", pid: null, status: "running" as const, startedAt: "t" }
          : undefined
      ),
    })

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
    })

    const run = await runner.start({
      workflowId: "parallel-test",
      stages: [
        {
          steps: [
            { label: "a", adapter: "mock", prompt: "do a" },
            { label: "b", adapter: "mock", prompt: "do b" },
          ],
        },
      ],
    })

    // Poll until terminal.
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !["done", "failed", "cancelled"].includes(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("done")
    expect(spawnedIds).toHaveLength(2)
    expect(final?.stages).toHaveLength(1)
    expect(final?.stages[0]?.steps.every(s => s.status === "done")).toBe(true)
  })

  it("stage barrier: stage 2 does not start until stage 1 fully completes", async () => {
    const bus = createSessionEventBus()
    const spawnOrder: string[] = []
    const registry = makeMockRegistry({
      spawnAgent: vi.fn((input) => {
        const id = `sess_${spawnOrder.length}`
        spawnOrder.push(input.label ?? id)
        return {
          id,
          kind: "agent-cli" as const,
          workspaceSlug: "test",
          command: "mock",
          pid: null,
          status: "running" as const,
          startedAt: new Date().toISOString(),
          cwd: input.cwd,
        }
      }),
      sendPrompt: vi.fn(async (sessionId: string) => {
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      }),
      get: vi.fn((id) => ({ id, kind: "agent-cli" as const, workspaceSlug: "test", command: "mock", pid: null, status: "running" as const, startedAt: "t" })),
    })

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
    })

    const run = await runner.start({
      workflowId: "stage-order",
      stages: [
        { steps: [{ label: "stage1-step", adapter: "mock", prompt: "go" }] },
        { steps: [{ label: "stage2-step", adapter: "mock", prompt: "go" }] },
      ],
    })

    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !["done", "failed", "cancelled"].includes(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("done")
    expect(final?.stages).toHaveLength(2)
    expect(final?.stages[0]?.status).toBe("done")
    expect(final?.stages[1]?.status).toBe("done")
  })

  it("sessionRef reuses an earlier step's session instead of spawning a new one", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry({
      spawnAgent: vi.fn((input) => ({
        id: "sess_producer",
        kind: "agent-cli" as const,
        workspaceSlug: "test",
        command: "mock",
        pid: null,
        status: "running" as const,
        startedAt: new Date().toISOString(),
        cwd: input.cwd,
      })),
      sendPrompt: vi.fn(async (sessionId: string) => {
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      }),
      get: vi.fn((id) => (id === "sess_producer" ? { id, kind: "agent-cli" as const, workspaceSlug: "test", command: "mock", pid: null, status: "running" as const, startedAt: "t" } : undefined)),
    })

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
    })

    const run = await runner.start({
      workflowId: "session-ref-test",
      stages: [
        { steps: [{ label: "producer", adapter: "mock", prompt: "produce" }] },
        { steps: [{ label: "verifier", sessionRef: "producer", prompt: "verify" }] },
      ],
    })

    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !["done", "failed", "cancelled"].includes(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("done")
    const verifierStep = final?.stages[1]?.steps[0]
    expect(verifierStep?.sessionId).toBe("sess_producer")
    // Only one session was ever spawned (spawnAgent called once).
    expect((registry.spawnAgent as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1)
  })

  it("a failed step fails the stage, the run, and skips remaining stages", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry({
      spawnAgent: vi.fn((input) => ({
        id: "sess_fail",
        kind: "agent-cli" as const,
        workspaceSlug: "test",
        command: "mock",
        pid: null,
        status: "running" as const,
        startedAt: new Date().toISOString(),
        cwd: input.cwd,
      })),
      sendPrompt: vi.fn(async (sessionId: string) => {
        bus.emit({ type: "session:awaiting-input", sessionId, ts: "t" })
      }),
      get: vi.fn((id) =>
        id === "sess_fail"
          ? { id, kind: "agent-cli" as const, workspaceSlug: "test", command: "mock", pid: null, status: "running" as const, startedAt: "t", awaitingInput: true }
          : undefined
      ),
    })

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
    })

    // Default policy is "fail" when a session asks for input mid-step.
    const run = await runner.start({
      workflowId: "fail-test",
      stages: [
        { steps: [{ label: "step1", adapter: "mock", prompt: "go" }] },
        { steps: [{ label: "step2", adapter: "mock", prompt: "should not run" }] },
      ],
    })

    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !["done", "failed", "cancelled"].includes(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("failed")
    expect(final?.stages[0]?.status).toBe("failed")
    expect(final?.stages[1]?.status).toBe("pending")
    // The FAILED step still resolves its sessionId (the session spawned
    // before the failure) — this is what lets the CI driver `agent_output`
    // a dead session's last words instead of reporting a bare "failed"
    // with no handle to diagnose (the observed blind spot).
    expect(final?.stages[0]?.steps[0]?.sessionId).toBe("sess_fail")
    expect(final?.result?.sessionIds).toContain("sess_fail")
  })

  it("cancel() stops the run", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: vi.fn(async () => ({
        startSession: async () => ({
          sessionId: "s",
          send: async function* () {
            await new Promise<void>(() => {})
            yield { kind: "text-delta", text: "" }
          },
          cancel: async () => {},
          close: async () => {},
        }),
      })),
    })

    const run = await runner.start({
      workflowId: "cancel-test",
      stages: [
        { steps: [{ label: "step1", adapter: "mock", prompt: "do something" }] },
        { steps: [{ label: "step2", adapter: "mock", prompt: "and more" }] },
      ],
    })

    runner.cancel(run.runId)
    await new Promise(res => setTimeout(res, 10))

    const status = runner.status(run.runId)
    expect(["cancelled", "running"]).toContain(status?.status)
  })

  it("cancel kills the in-flight agent step's session, the next stage never starts, and every row settles to a terminal status", async () => {
    const bus = createSessionEventBus()
    const descriptors = new Map<string, SessionDescriptor>()
    const registry = makeMockRegistry({
      spawnAgent: vi.fn((input) => {
        const id = `sess_${descriptors.size}`
        const desc: SessionDescriptor = {
          id,
          kind: "agent-cli" as const,
          workspaceSlug: "test",
          command: "mock",
          pid: null,
          status: "running" as const,
          startedAt: new Date().toISOString(),
          cwd: input.cwd,
        }
        descriptors.set(id, desc)
        return desc
      }),
      // Never turn-ends on its own — only a kill (or a real reply) ever
      // settles this step's wait, so the step is reliably still in flight
      // when `cancel()` fires.
      sendPrompt: vi.fn(async () => {}),
      get: vi.fn((id: string) => descriptors.get(id)),
      // A realistic `kill()` — flips status and emits `session:exited`, the
      // same signal `SessionsRegistryAgentHost.waitTurnEnd` listens for.
      kill: vi.fn((id: string) => {
        const desc = descriptors.get(id)
        if (!desc || desc.status === "killed") return false
        desc.status = "killed"
        bus.emit({ type: "session:exited", sessionId: id, status: "killed", ts: new Date().toISOString() })
        return true
      }),
      archiveSession: vi.fn((id: string) => {
        const desc = descriptors.get(id)!
        desc.archived = true
        return desc
      }),
    })

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
    })

    const run = await runner.start({
      workflowId: "cancel-kill-test",
      stages: [
        { steps: [{ label: "step1", adapter: "mock", prompt: "go" }] },
        { steps: [{ label: "step2", adapter: "mock", prompt: "should never run" }] },
      ],
    })

    // Wait for step1 to actually spawn (its session is genuinely in flight)
    // before cancelling — otherwise we'd only be testing the spawn-race path.
    for (let i = 0; i < 100 && descriptors.size === 0; i++) await waitNextTick()
    expect(descriptors.size).toBe(1)

    runner.cancel(run.runId)

    // `cancel()` flips `run.status` to "cancelled" synchronously — poll on
    // the STEP row instead, which only settles once `executeRunWorkflow`'s
    // own promise actually unwinds through its aborted-catch branch.
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final?.stages[0]?.steps[0]?.status === "running"; i++) {
      await new Promise(res => setTimeout(res, 5))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("cancelled")
    // The session was actually killed, not just left running under a
    // "cancelled" label painted over it.
    expect(registry.kill).toHaveBeenCalledWith("sess_0")
    expect(descriptors.get("sess_0")?.status).toBe("killed")
    // The interrupted step settles to a terminal status of its own —
    // `cancelled`, never left `running` forever.
    expect(final?.stages[0]?.steps[0]?.status).toBe("cancelled")
    // F45: the stage itself is `cancelled` too — not `failed`. Nothing in
    // it actually failed; it was interrupted by the cancel.
    expect(final?.stages[0]?.status).toBe("cancelled")
    // Stage 2 never started at all.
    expect(final?.stages[1]?.status).not.toBe("running")
    expect(final?.stages[1]?.steps[0]?.status).toBe("skipped")
    expect(final?.stages[1]?.status).toBe("cancelled")
    expect(registry.spawnAgent).toHaveBeenCalledTimes(1)
  })

  it("cancel firing WHILE an agent step's session is still spawning still kills it once it registers (the exact reported race)", async () => {
    // Live repro this closes: a `workflow_cancel` landing right as an agent
    // step's session was mid-spawn used to be invisible to `cancel()`'s
    // `releaseAll()` (which only reaches sessions already tracked at the
    // moment it runs) — the session then finished registering a moment
    // later, unkilled, and ran to completion as if nothing had happened.
    const bus = createSessionEventBus()
    const descriptors = new Map<string, SessionDescriptor>()
    let releaseSpawn: (() => void) | undefined
    const spawnGate = new Promise<void>(resolve => {
      releaseSpawn = resolve
    })
    const registry = makeMockRegistry({
      spawnAgent: vi.fn((input) => {
        const id = `sess_${descriptors.size}`
        const desc: SessionDescriptor = {
          id,
          kind: "agent-cli" as const,
          workspaceSlug: "test",
          command: "mock",
          pid: null,
          status: "running" as const,
          startedAt: new Date().toISOString(),
          cwd: input.cwd,
        }
        descriptors.set(id, desc)
        return desc
      }),
      sendPrompt: vi.fn(async () => {}),
      get: vi.fn((id: string) => descriptors.get(id)),
      kill: vi.fn((id: string) => {
        const desc = descriptors.get(id)
        if (!desc || desc.status === "killed") return false
        desc.status = "killed"
        bus.emit({ type: "session:exited", sessionId: id, status: "killed", ts: new Date().toISOString() })
        return true
      }),
      archiveSession: vi.fn((id: string) => {
        const desc = descriptors.get(id)!
        desc.archived = true
        return desc
      }),
    })

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      // The adapter boot (`startSession`) blocks on `spawnGate` — this is the
      // window `cancel()` fires inside, before the session has registered.
      resolveAgentAdapter: vi.fn(async () => ({
        startSession: async () => {
          await spawnGate
          return {
            sessionId: "adapter_x",
            send: async function* () {},
            cancel: async () => {},
            close: async () => {},
          }
        },
      })),
    })

    const run = await runner.start({
      workflowId: "spawn-race",
      stages: [{ steps: [{ label: "step1", adapter: "mock", prompt: "go" }] }],
    })

    // Cancel lands BEFORE the spawn has registered any session at all.
    expect(descriptors.size).toBe(0)
    runner.cancel(run.runId)
    expect(runner.status(run.runId)?.status).toBe("cancelled")
    expect(descriptors.size).toBe(0)

    // Now let the (already-in-flight) spawn actually complete.
    releaseSpawn!()

    for (let i = 0; i < 100 && descriptors.size === 0; i++) await waitNextTick()
    expect(descriptors.size).toBe(1)

    for (let i = 0; i < 100 && descriptors.get("sess_0")?.status !== "killed"; i++) {
      await new Promise(res => setTimeout(res, 5))
    }
    expect(descriptors.get("sess_0")?.status).toBe("killed")
  })

  it("list() returns all runs", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()
    const isolated = join(mkdtempSync(join(tmpdir(), "workflow-list-")), "runs.json")
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath: isolated,
    })

    await runner.start({ workflowId: "w1", stages: [{ steps: [{ label: "s", adapter: "mock" }] }] })
    await runner.start({ workflowId: "w2", stages: [{ steps: [{ label: "s", adapter: "mock" }] }] })

    expect(runner.list()).toHaveLength(2)
  })
})

// ── AIP-58 §3(a) run.requestInput ───────────────────────────────────────

describe("WorkflowRunner — AIP-58 §3(a) run.requestInput", () => {
  it("recordInputRequest on a session not owned by a running workflow step is a tool error, no side effect", () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()
    const runner = createRunner({ registry, sessionEvents: bus, resolveAgentAdapter: makeMockAdapter() })
    const result = runner.recordInputRequest("sess_unknown", { prompt: "what?" })
    expect(result).toEqual({ ok: false, error: "session_not_in_workflow_step" })
  })

  it("suspends an agent step on the signal; an invalid resume payload is rejected (still suspended), a valid one resumes the SAME session and re-evaluates the step", async () => {
    const bus = createSessionEventBus()
    const sentPrompts: string[] = []
    let requestRecorded = false
    // `runner` is referenced from inside `sendPrompt` below but only ever
    // CALLED after `runner` is assigned (the run hasn't started yet).
    let runner!: ReturnType<typeof createWorkflowRunner>

    const registry = makeMockRegistry({
      spawnAgent: vi.fn((input) => ({
        id: "sess_draft",
        kind: "agent-cli" as const,
        workspaceSlug: "test",
        command: "mock",
        pid: null,
        status: "running" as const,
        startedAt: new Date().toISOString(),
        cwd: input.cwd,
        label: input.label,
      })),
      sendPrompt: vi.fn(async (sessionId: string, prompt: string) => {
        sentPrompts.push(prompt)
        if (!requestRecorded) {
          requestRecorded = true
          // Simulates the agent calling the `run_request_input` MCP tool
          // mid-turn, before its turn ends.
          const result = runner.recordInputRequest(sessionId, {
            prompt: "what tone should the brief use — formal or casual?",
            schema: {
              type: "object",
              properties: { tone: { enum: ["formal", "casual"] } },
              required: ["tone"],
            },
          })
          expect(result.ok).toBe(true)
        }
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      }),
      get: vi.fn((id) =>
        id === "sess_draft"
          ? { id, kind: "agent-cli" as const, workspaceSlug: "test", command: "mock", pid: null, status: "running" as const, startedAt: "t" }
          : undefined
      ),
    })

    runner = createRunner({ registry, sessionEvents: bus, resolveAgentAdapter: makeMockAdapter() })

    const run = await runner.start({
      workflowId: "pricing-brief",
      stages: [{ steps: [{ label: "draft", adapter: "mock", prompt: "write it" }] }],
    })

    const suspendedOrFailed = new Set(["awaiting-input", "failed"])
    let parked = runner.status(run.runId)
    for (let i = 0; i < 100 && parked && !suspendedOrFailed.has(parked.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      parked = runner.status(run.runId)
    }
    expect(parked?.status).toBe("awaiting-input")
    expect(parked?.error).toBeUndefined()
    expect(parked?.awaitingSuspend).toMatchObject({
      stepId: "draft",
      reason: "input-required",
      prompt: "what tone should the brief use — formal or casual?",
    })
    // §3: `StepRecord.suspend` on the STEP itself — the transcriber UI
    // contract (`stages[].steps[].suspend { reason, prompt, schema }`).
    expect(parked?.stages[0]?.steps[0]?.suspend).toEqual({
      reason: "input-required",
      prompt: "what tone should the brief use — formal or casual?",
      schema: { type: "object", properties: { tone: { enum: ["formal", "casual"] } }, required: ["tone"] },
    })

    // §3/§9: a resume payload that fails `suspend.schema` is rejected
    // WITHOUT transitioning the run — it stays suspended.
    const invalid = runner.resumeSuspend(run.runId, { payload: { tone: "sarcastic" } })
    expect(invalid).toMatchObject({ ok: false, error: "invalid_payload" })
    expect(runner.status(run.runId)?.status).toBe("awaiting-input")
    expect(runner.status(run.runId)?.awaitingSuspend?.stepId).toBe("draft")

    // A valid payload resumes — sent as the step's NEXT prompt to the SAME
    // session, then the outcome rule is re-applied (no outputSchema here ⇒
    // vacuous contract ⇒ succeeds).
    const valid = runner.resumeSuspend(run.runId, { payload: { tone: "formal" } })
    expect(valid.ok).toBe(true)

    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }
    expect(final?.status).toBe("done")
    expect(final?.awaitingSuspend).toBeUndefined()
    expect(final?.stages[0]?.steps[0]?.suspend).toBeUndefined()
    expect(sentPrompts).toEqual([
      "write it\n\nIf you need information you don't have, call the run_request_input tool instead of asking in your reply.",
      JSON.stringify({ tone: "formal" }),
    ])
  })
})

// ── Persistence tests ─────────────────────────────────────────────────

describe("WorkflowRunner persistence", () => {
  let tmpDir: string
  let persistPath: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "workflow-runner-test-"))
    persistPath = join(tmpDir, "workflow-runs.json")
    trackedRunners = []
  })

  afterEach(async () => {
    // Every runner this suite created drains its queued writes before the
    // directory goes away; `dispose()` also clears its timers and listeners.
    await Promise.all((trackedRunners ?? []).map(runner => runner.dispose()))
    trackedRunners = undefined
    // Secondary guard only: the drain above is what makes this race-free.
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it("persists runs to disk on start()", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath,
    })

    const run = await runner.start({ workflowId: "persist-test", stages: [{ steps: [{ label: "s", adapter: "mock" }] }] })

    await runner.flush()
    const file = runFilePath(runStoreDir(persistPath), run.runId)!
    expect(existsSync(file)).toBe(true)
    expect(readRunFull(file)?.runId).toBe(run.runId)
  })

  it("loads persisted runs on init", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry({
      sendPrompt: vi.fn(async (sessionId: string) => {
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      }),
    })

    const runner1 = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath,
    })

    const run = await runner1.start({ workflowId: "reload-test", stages: [{ steps: [{ label: "s", adapter: "mock", prompt: "go" }] }] })
    const terminal = new Set(["done", "failed", "cancelled"])
    for (let i = 0; i < 50; i++) {
      const s = runner1.status(run.runId)
      if (s && terminal.has(s.status)) break
      await new Promise(res => setTimeout(res, 10))
    }

    const runner2 = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath,
    })
    expect(runner2.status(run.runId)).toBeDefined()
    expect(runner2.list()).toHaveLength(1)
  })

  it("F44b: finalizes stuck running/pending steps as cancelled/skipped for an already-cancelled run found on restart", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()

    // Reproduces the crash's second defect: `cancel()` flips `run.status`
    // to "cancelled" and persists synchronously, but the daemon died
    // (the F44 unhandled rejection, or any other crash) before the run's
    // own promise chain reached the step/stage finalization in its catch
    // block — so the persisted file has a terminal run with a step stuck
    // "running" forever.
    const stuckRun = {
      runId: "wfrun_stuckcancel1",
      workflowId: "cancelled-run",
      status: "cancelled",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      stages: [
        {
          index: 0,
          status: "running",
          steps: [
            { index: 0, label: "clean-chunk[0]", status: "running", sessionId: "sess_x" },
            { index: 1, label: "clean-chunk[1]", status: "pending" },
            { index: 2, label: "clean-chunk[2]", status: "done" },
          ],
        },
      ],
      result: { sessionIds: ["sess_x"] },
    }
    writeFileSync(persistPath, JSON.stringify([stuckRun], null, 2), "utf8")

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath,
    })

    const s = runner.status("wfrun_stuckcancel1")
    expect(s?.status).toBe("cancelled")
    expect(s?.stages[0]?.steps[0]).toMatchObject({ label: "clean-chunk[0]", status: "cancelled" })
    expect(s?.stages[0]?.steps[0]?.phase).toBeUndefined()
    expect(s?.stages[0]?.steps[1]).toMatchObject({
      label: "clean-chunk[1]",
      status: "skipped",
      skipReason: "run-cancelled",
    })
    expect(s?.stages[0]?.steps[2]).toMatchObject({ label: "clean-chunk[2]", status: "done" })
    // F45: a stage of a CANCELLED run whose steps are only done/cancelled/
    // skipped must itself be `cancelled`, not `failed` — nothing in it
    // actually failed. Seen live on wfrun_c6ae5a52 (repaired at boot by
    // this exact function reporting the stage as `failed`).
    expect(s?.stages[0]?.status).toBe("cancelled")

    // Persisted immediately, the same way the host-interrupted correction is.
    await runner.flush()
    const persisted = readRunFull(runFilePath(runStoreDir(persistPath), "wfrun_stuckcancel1")!)
    expect(persisted?.stages[0]?.steps[0]?.status).toBe("cancelled")
    expect(persisted?.stages[0]?.status).toBe("cancelled")
  })

  it("F45: a cancelled run's stage stays `failed` if one of its steps genuinely failed before the cancel landed", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()

    // A step already `failed` (a real error, not the cancel) sits alongside
    // steps the cancel itself resolves — the stage must NOT be painted over
    // as `cancelled`; it stays `failed` because something in it actually did.
    const stuckRun = {
      runId: "wfrun_stuckcancel2",
      workflowId: "cancelled-run-with-failure",
      status: "cancelled",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      stages: [
        {
          index: 0,
          status: "running",
          steps: [
            { index: 0, label: "already-failed", status: "failed", error: "boom" },
            { index: 1, label: "in-flight", status: "running", sessionId: "sess_z" },
            { index: 2, label: "never-started", status: "pending" },
          ],
        },
      ],
      result: { sessionIds: ["sess_z"] },
    }
    writeFileSync(persistPath, JSON.stringify([stuckRun], null, 2), "utf8")

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath,
    })

    const s = runner.status("wfrun_stuckcancel2")
    expect(s?.stages[0]?.steps[0]).toMatchObject({ label: "already-failed", status: "failed" })
    expect(s?.stages[0]?.steps[1]).toMatchObject({ label: "in-flight", status: "cancelled" })
    expect(s?.stages[0]?.steps[2]).toMatchObject({ label: "never-started", status: "skipped" })
    expect(s?.stages[0]?.status).toBe("failed")
  })

  it("F44b: finalizes stuck steps as failed (interrupted by daemon restart) for an already-terminal failed run found on restart", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()

    const stuckRun = {
      runId: "wfrun_stuckfailed1",
      workflowId: "failed-run",
      status: "failed",
      error: "some earlier step error",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      stages: [
        {
          index: 0,
          status: "running",
          steps: [{ index: 0, label: "other-step", status: "running", sessionId: "sess_y" }],
        },
      ],
      result: { sessionIds: ["sess_y"] },
    }
    writeFileSync(persistPath, JSON.stringify([stuckRun], null, 2), "utf8")

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath,
    })

    const s = runner.status("wfrun_stuckfailed1")
    expect(s?.status).toBe("failed")
    // The run's own top-level error is untouched — only the stuck step gets
    // the daemon-restart reason, not the run's original failure reason.
    expect(s?.error).toBe("some earlier step error")
    expect(s?.stages[0]?.steps[0]).toMatchObject({
      label: "other-step",
      status: "failed",
      error: "interrupted by daemon restart",
    })
    expect(s?.stages[0]?.status).toBe("failed")
  })

  it("marks running/awaiting-input runs as failed on restart", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()

    const fakeRun = {
      runId: "wfrun_fakeid1",
      workflowId: "stale-run",
      status: "running",
      startedAt: new Date().toISOString(),
      stages: [{ index: 0, status: "running", steps: [{ index: 0, label: "step1", status: "running" }] }],
      result: { sessionIds: [] },
    }
    const fakeRun2 = {
      runId: "wfrun_fakeid2",
      workflowId: "stale-run2",
      status: "awaiting-input",
      startedAt: new Date().toISOString(),
      stages: [],
      result: { sessionIds: [] },
    }
    writeFileSync(persistPath, JSON.stringify([fakeRun, fakeRun2], null, 2), "utf8")

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath,
    })

    const s1 = runner.status("wfrun_fakeid1")
    const s2 = runner.status("wfrun_fakeid2")
    expect(s1?.status).toBe("failed")
    expect(s1?.error).toBe("interrupted by daemon restart")
    expect(s2?.status).toBe("failed")
    expect(s2?.error).toBe("interrupted by daemon restart")
  })

  it("keeps a run parked at a kind:\"suspend\" step suspended on restart (AIP-15 rule 7)", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()

    const suspendedRun = {
      runId: "wfrun_suspended1",
      workflowId: "suspend-run",
      status: "awaiting-input",
      startedAt: new Date().toISOString(),
      stages: [{ index: 0, status: "done", steps: [{ index: 0, label: "setup", status: "done" }] }],
      result: { sessionIds: [] },
      awaitingSuspend: { stepId: "wait", on: ["human:ack"], since: new Date().toISOString() },
    }
    writeFileSync(persistPath, JSON.stringify([suspendedRun], null, 2), "utf8")

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath,
    })

    // ts#1195: a run parked at a `kind: "suspend"` step stays suspended on
    // reload — NOT failed with "interrupted by daemon restart".
    const s = runner.status("wfrun_suspended1")
    expect(s?.status).toBe("awaiting-input")
    expect(s?.error).toBeUndefined()
    expect(s?.awaitingSuspend?.stepId).toBe("wait")

    // A matching resume lands after the restart. The run's execution can't
    // resume, so — mirroring the approval path — the decision is recorded
    // (event emitted exactly once) and the run is marked failed with a
    // clear reason, never the silent pre-restart failure.
    const resumedRunIds: string[] = []
    bus.on("workflow:suspend-resumed", (ev) => resumedRunIds.push(ev.runId))
    const result = runner.resumeSuspend("wfrun_suspended1", { payload: "go" })
    expect(result.ok).toBe(true)
    const after = runner.status("wfrun_suspended1")
    expect(after?.status).toBe("failed")
    expect(after?.error).toBe("suspend resolved after daemon restart — the run's execution could not resume")
    expect(after?.awaitingSuspend).toBeUndefined()
    expect(resumedRunIds).toEqual(["wfrun_suspended1"])
  })

  it("still fails a plain awaiting-input run (no suspend record) on restart", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()

    const escalatedRun = {
      runId: "wfrun_escalated1",
      workflowId: "escalate-run",
      status: "awaiting-input",
      startedAt: new Date().toISOString(),
      stages: [],
      result: { sessionIds: [] },
    }
    writeFileSync(persistPath, JSON.stringify([escalatedRun], null, 2), "utf8")

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath,
    })

    const s = runner.status("wfrun_escalated1")
    expect(s?.status).toBe("failed")
    expect(s?.error).toBe("interrupted by daemon restart")
  })

  it("handles missing or malformed persist file gracefully", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()

    const runner1 = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath: join(tmpDir, "nonexistent.json"),
    })
    expect(runner1.list()).toHaveLength(0)

    writeFileSync(persistPath, "not valid json", "utf8")
    const runner2 = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persistPath,
    })
    expect(runner2.list()).toHaveLength(0)
  })

  it("dispose() drains a late suspend-resume write before teardown removes the dir", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()

    const suspendedRun = {
      runId: "wfrun_dispose_drain1",
      workflowId: "suspend-run",
      status: "awaiting-input",
      startedAt: new Date().toISOString(),
      stages: [{ index: 0, status: "done", steps: [{ index: 0, label: "setup", status: "done" }] }],
      result: { sessionIds: [] },
      awaitingSuspend: { stepId: "wait", on: ["human:ack"], since: new Date().toISOString() },
    }
    writeFileSync(persistPath, JSON.stringify([suspendedRun], null, 2), "utf8")

    // Hold the resume's persist open so it is definitely still in flight when
    // teardown would otherwise remove the directory.
    let releaseWrite!: () => void
    writeGate.wait = new Promise<void>(resolve => {
      releaseWrite = resolve
    })

    try {
      const runner = createRunner({
        registry,
        sessionEvents: bus,
        resolveAgentAdapter: makeMockAdapter(),
        persistPath,
      })
      expect(runner.resumeSuspend("wfrun_dispose_drain1", { payload: "go" }).ok).toBe(true)

      let disposed = false
      let simultaneouslyDisposed = false
      const disposal = runner.dispose().then(() => {
        disposed = true
      })
      // A concurrent second dispose must share the drain, not resolve early.
      const concurrentDisposal = runner.dispose().then(() => {
        simultaneouslyDisposed = true
      })
      await waitNextTick()
      expect(disposed).toBe(false)
      expect(simultaneouslyDisposed).toBe(false)

      releaseWrite()
      await Promise.all([disposal, concurrentDisposal])
      expect(disposed).toBe(true)
      expect(simultaneouslyDisposed).toBe(true)

      const persisted = readRunFull(runFilePath(runStoreDir(persistPath), "wfrun_dispose_drain1")!)
      expect(persisted?.status).toBe("failed")
    } finally {
      writeGate.wait = undefined
      releaseWrite?.()
    }
  })
})

// ── startFromFile tests ─────────────────────────────────────────────────

describe("WorkflowRunner.startFromFile", () => {
  let tmpDir: string

  // These fixtures include an `entry.mjs` that `loadWorkflowHandle` pulls in via
  // a dynamic `import()`. Under vitest that import is served by Vite's module
  // resolver, which refuses any path outside `server.fs.allow` (the project
  // root) — so a WORKFLOW.md written to the OS temp dir flakes with a spurious
  // "cannot import entry: Cannot find module …/entry.mjs" whenever vitest routes
  // the loader through the transform rather than externalising it. Native Node
  // (production) imports the same path fine; the flake is purely the harness.
  // Rooting the temp dir inside the package (under the always-gitignored
  // `node_modules/`) keeps every entry under the allow-root, so the import is
  // deterministic — mirroring the workflow-loader package's own on-disk fixtures.
  const inRootTmpBase = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "node_modules",
  )

  beforeEach(() => {
    tmpDir = mkdtempSync(join(inRootTmpBase, ".workflow-startFromFile-test-"))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function writeWorkflowMd(content: string): string {
    const path = join(tmpDir, "WORKFLOW.md")
    writeFileSync(path, content, "utf8")
    return path
  }

  function makeStubTools() {
    const doubleTool = defineTool({
      id: "demo.double",
      description: "Double a number.",
      inputSchema: z.object({ n: z.number() }),
      outputSchema: z.object({ n: z.number() }),
    })
    const addTenTool = defineTool({
      id: "demo.add-ten",
      description: "Add ten.",
      inputSchema: z.object({ n: z.number() }),
      outputSchema: z.object({ n: z.number() }),
    })
    const provider = defineDriver({
      id: "math-builtin",
      name: "Math",
      description: "Trivial arithmetic.",
      kind: "builtin",
      implements: [
        { tool: "demo.double", version: "0.1.0" },
        { tool: "demo.add-ten", version: "0.1.0" },
      ],
      implementations: [
        implementTool(doubleTool, ({ input }) => ({ n: input.n * 2 })),
        implementTool(addTenTool, ({ input }) => ({ n: input.n + 10 })),
      ],
    })
    return {
      tools: { "demo.double": doubleTool, "demo.add-ten": addTenTool },
      candidates: [provider],
    }
  }

  it("loads and runs a declarative WORKFLOW.md to done with stub tools", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()
    const { tools, candidates } = makeStubTools()
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools, candidates }),
    })

    const path = writeWorkflowMd(`---
name: Double then add
id: double-add
description: Double the input, then add ten.
version: 0.1.0
inputs: {}
outputs: {}
steps:
  - id: d
    kind: tool
    tool: demo.double
    inputs:
      n: $input.n
  - id: a
    kind: tool
    tool: demo.add-ten
    inputs:
      n: $steps.d.n
---

# Double then add
`)

    const run = await runner.startFromFile({ path, input: { n: 5 } })
    expect(run.status).toBe("running")
    expect(run.runId).toMatch(/^wfrun_/)
    expect(run.workflowId).toBe("double-add")

    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("done")
    expect(final?.stages[0]?.status).toBe("done")
    expect(final?.stages[0]?.steps[0]?.status).toBe("done")
    // The workflow's own final output is kept on the run record (persisted
    // with it) — not only buried in the last step's `output`.
    expect(final?.output).toEqual({ n: 20 })
  })

  // F35: a replay whose map items all hit the step cache used to list no
  // item step at all — the item is only discovered via onStepStart.
  it("a cache-hit map item still surfaces as a done step, marked cached, on a replay with the same cacheKey", async () => {
    vi.stubEnv("HOME", tmpDir) // createFileStepCache's default dir is under homedir()
    try {
      const bus = createSessionEventBus()
      const registry = makeMockRegistry()
      const { tools, candidates } = makeStubTools()
      const runner = createRunner({
        registry,
        sessionEvents: bus,
        resolveAgentAdapter: makeMockAdapter(),
        compileWorkflow: (handle) => compileWorkflow(handle, { tools, candidates }),
      })
      const path = writeWorkflowMd(`---
name: Cached map
id: cached-map
description: Doubles each item; the item step is cacheable.
version: 0.1.0
inputs: {}
outputs: {}
steps:
  - id: chunks
    kind: map
    over: $input.xs
    steps:
      - id: clean-chunk
        kind: tool
        tool: demo.double
        cacheable: true
        inputs:
          n: $item
---

# Cached map
`)
      const runToEnd = async () => {
        const run = await runner.startFromFile({ path, input: { xs: [1, 2] }, cacheKey: "f35-replay" })
        const terminal = new Set(["done", "failed", "cancelled"])
        let final = runner.status(run.runId)
        for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
          await new Promise(res => setTimeout(res, 10))
          final = runner.status(run.runId)
        }
        return final
      }

      const first = await runToEnd()
      expect(first?.status).toBe("done")
      const firstItems = first?.stages[0]?.steps.filter(s => s.label.startsWith("clean-chunk")) ?? []
      expect(firstItems.map(s => s.label).sort()).toEqual(["clean-chunk[0]", "clean-chunk[1]"])
      expect(firstItems.every(s => s.cached === undefined)).toBe(true)

      const replay = await runToEnd()
      expect(replay?.status).toBe("done")
      const items = replay?.stages[0]?.steps.filter(s => s.label.startsWith("clean-chunk")) ?? []
      expect(items.map(s => s.label).sort()).toEqual(["clean-chunk[0]", "clean-chunk[1]"])
      for (const s of items) {
        expect(s.status).toBe("done")
        expect(s.cached).toBe(true)
        expect(s.startedAt).toBeDefined()
        expect(s.endedAt).toBeDefined()
        expect(s.output).toEqual({ n: s.label === "clean-chunk[0]" ? 2 : 4 })
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  // AIP-58 §3 Outcome rule: "invalid or missing required input is checked
  // before any step runs". This is the `startFromFile` half of the P1
  // validation seam (see `@agentproto/workflow-runtime`'s
  // `validateWorkflowInput` for the normalizer + ajv unit tests).
  it("rejects a run with missing required input before dispatching any step or spawning a session", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()
    const { tools, candidates } = makeStubTools()
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools, candidates }),
    })

    const path = writeWorkflowMd(`---
name: Double then add
id: double-add-validated
description: Double the input, then add ten.
version: 0.1.0
inputs:
  type: object
  properties:
    n: { type: number }
  required: ["n"]
outputs: {}
steps:
  - id: d
    kind: tool
    tool: demo.double
    inputs:
      n: $input.n
  - id: a
    kind: tool
    tool: demo.add-ten
    inputs:
      n: $steps.d.n
---

# Double then add
`)

    // Missing the required `n` — rejected synchronously, never reaches "running".
    const run = await runner.startFromFile({ path, input: {} })

    expect(run.status).toBe("failed")
    expect(run.errorCode).toBe("invalid-input")
    expect(run.error).toContain("n")
    expect(run.stages).toEqual([])
    expect(registry.spawnAgent).not.toHaveBeenCalled()

    // Status stays "failed" — there is no background dispatch to race.
    await waitNextTick()
    expect(runner.status(run.runId)?.status).toBe("failed")
  })

  it("parks a run at a kind:\"suspend\" step and resumes it to done (AIP-15 rule 7)", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()
    const { tools, candidates } = makeStubTools()
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools, candidates }),
      persistPath: join(tmpDir, "workflow-runs.json"),
    })

    const path = writeWorkflowMd(`---
name: Double then suspend
id: double-suspend
description: Double the input, then suspend until an external event.
version: 0.1.0
inputs: {}
outputs: {}
steps:
  - id: d
    kind: tool
    tool: demo.double
    inputs:
      n: $input.n
  - id: wait
    kind: suspend
    resume:
      on: ["human:ack"]
---

# Double then suspend
`)

    const run = await runner.startFromFile({ path, input: { n: 5 } })

    // The run parks at the suspend step — awaiting-input, not failed.
    const suspended = new Set(["awaiting-input", "failed"])
    let parked = runner.status(run.runId)
    for (let i = 0; i < 100 && parked && !suspended.has(parked.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      parked = runner.status(run.runId)
    }
    expect(parked?.status).toBe("awaiting-input")
    expect(parked?.error).toBeUndefined()
    expect(parked?.awaitingSuspend?.stepId).toBe("wait")

    // Resume through the normal resume path → the run completes.
    const result = runner.resumeSuspend(run.runId, { stepId: "wait", payload: { ack: true } })
    expect(result.ok).toBe(true)

    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }
    expect(final?.status).toBe("done")
    expect(final?.awaitingSuspend).toBeUndefined()
  })

  it("exposes compiled agent step ids in run.stages and resolves sessionIds", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry({
      spawnAgent: vi.fn((input) => {
        return {
          id: "sess_review_001",
          kind: "agent-cli" as const,
          workspaceSlug: "test",
          command: "mock",
          pid: null,
          status: "running" as const,
          startedAt: new Date().toISOString(),
          cwd: input.cwd,
          label: input.label,
        }
      }),
      sendPrompt: vi.fn(async (sessionId: string) => {
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      }),
      get: vi.fn((id) =>
        id === "sess_review_001"
          ? { id, kind: "agent-cli" as const, workspaceSlug: "test", command: "mock", pid: null, status: "running" as const, startedAt: "t" }
          : undefined
      ),
    })
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
    })

    writeFileSync(
      join(tmpDir, "entry.mjs"),
      `export default {
        name: "Review",
        id: "review-wf",
        description: "Review workflow.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [
          { id: "review", kind: "agent", adapter: "mock", prompt: () => "review it" },
        ],
      }`,
      "utf8",
    )
    const path = writeWorkflowMd(`---
name: Review
id: review-wf
description: Review workflow.
version: 0.1.0
entry: ./entry.mjs
inputs: {}
outputs: {}
steps:
  - id: review
    kind: agent
---
`)

    const run = await runner.startFromFile({ path })
    expect(run.status).toBe("running")

    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("done")
    expect(final?.stages).toHaveLength(1)
    expect(final?.stages[0]?.steps).toHaveLength(1)
    expect(final?.stages[0]?.steps[0]?.label).toBe("review")
    expect(final?.stages[0]?.steps[0]?.sessionId).toBe("sess_review_001")
    expect(final?.result?.sessionIds).toEqual(["sess_review_001"])
  })

  it("supervisorSessionId threads into every step spawn as parentSessionId", async () => {
    const bus = createSessionEventBus()
    const spawnAgent = vi.fn((input: { cwd?: string; label?: string; parentSessionId?: string }) => ({
      id: "sess_child_001",
      kind: "agent-cli" as const,
      workspaceSlug: "test",
      command: "mock",
      pid: null,
      status: "running" as const,
      startedAt: "t",
      cwd: input.cwd,
      label: input.label,
      parentSessionId: input.parentSessionId,
    }))
    const registry = makeMockRegistry({
      spawnAgent,
      sendPrompt: vi.fn(async (sessionId: string) => {
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      }),
      get: vi.fn((id) =>
        id === "sess_child_001"
          ? { id, kind: "agent-cli" as const, workspaceSlug: "test", command: "mock", pid: null, status: "running" as const, startedAt: "t" }
          : undefined,
      ),
    })
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
    })

    writeFileSync(
      join(tmpDir, "entry.mjs"),
      `export default {
        name: "Review",
        id: "review-supervised",
        description: "Review workflow.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [
          { id: "review", kind: "agent", adapter: "mock", prompt: () => "review it" },
        ],
      }`,
      "utf8",
    )
    const path = writeWorkflowMd(`---
name: Review
id: review-supervised
description: Review workflow.
version: 0.1.0
entry: ./entry.mjs
inputs: {}
outputs: {}
steps:
  - id: review
    kind: agent
---
`)

    const run = await runner.startFromFile({ path, supervisorSessionId: "sess_parent_001" })
    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("done")
    expect(spawnAgent).toHaveBeenCalledTimes(1)
    expect(spawnAgent.mock.calls[0]?.[0]?.parentSessionId).toBe("sess_parent_001")
  })

  // F25: an app-owned workflow run through `startFromFile` with no explicit
  // `cwd` defaults agent-step spawns to the owning app's root (the same root
  // #1395's app-bundled cli drivers spawn under) — never the daemon's own
  // process cwd, which the original bug report saw resolve to "/".
  it("F25: an app-owned workflow with no explicit cwd defaults the agent step's spawn cwd to the app root", async () => {
    const bus = createSessionEventBus()
    const spawnAgent = vi.fn((input: { cwd?: string; label?: string }) => ({
      id: "sess_review_002",
      kind: "agent-cli" as const,
      workspaceSlug: "test",
      command: "mock",
      pid: null,
      status: "running" as const,
      startedAt: new Date().toISOString(),
      cwd: input.cwd,
      label: input.label,
    }))
    const registry = makeMockRegistry({
      spawnAgent,
      sendPrompt: vi.fn(async (sessionId: string) => {
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      }),
      get: vi.fn((id) =>
        id === "sess_review_002"
          ? { id, kind: "agent-cli" as const, workspaceSlug: "test", command: "mock", pid: null, status: "running" as const, startedAt: "t" }
          : undefined
      ),
    })
    const appRegistry = createAppRegistry()
    // A real, writable directory (not a fake path) — the app ledger bridge
    // best-effort-writes under `<dir>/data/state/`, which would otherwise
    // warn-and-skip on a nonexistent root.
    const appRoot = tmpDir
    appRegistry.upsertApp({
      appId: "@test/review-app",
      dir: appRoot,
      agents: [],
      workflows: [{ id: "review-wf-cwd", path: join(tmpDir, ".agentproto", "workflows", "review-wf-cwd", "WORKFLOW.md") }],
      unvalidatedAgentTools: [],
    })
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
      appRegistry,
    })

    writeFileSync(
      join(tmpDir, "entry.mjs"),
      `export default {
        name: "Review",
        id: "review-wf-cwd",
        description: "Review workflow.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [
          { id: "review", kind: "agent", adapter: "mock", prompt: () => "review it" },
        ],
      }`,
      "utf8",
    )
    const path = writeWorkflowMd(`---
name: Review
id: review-wf-cwd
description: Review workflow.
version: 0.1.0
entry: ./entry.mjs
inputs: {}
outputs: {}
steps:
  - id: review
    kind: agent
---
`)

    const run = await runner.startFromFile({ path })
    // Recorded on the run immediately, even before the spawn happens — F25's
    // "never silently invisible" requirement.
    expect(run.cwd).toBe(appRoot)

    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("done")
    expect(spawnAgent).toHaveBeenCalledTimes(1)
    expect(spawnAgent.mock.calls[0]![0].cwd).toBe(appRoot)
  })

  it("F25: an explicit cwd still wins even when the workflow is app-owned", async () => {
    const bus = createSessionEventBus()
    const spawnAgent = vi.fn((input: { cwd?: string; label?: string }) => ({
      id: "sess_review_003",
      kind: "agent-cli" as const,
      workspaceSlug: "test",
      command: "mock",
      pid: null,
      status: "running" as const,
      startedAt: new Date().toISOString(),
      cwd: input.cwd,
      label: input.label,
    }))
    const registry = makeMockRegistry({
      spawnAgent,
      sendPrompt: vi.fn(async (sessionId: string) => {
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      }),
      get: vi.fn((id) =>
        id === "sess_review_003"
          ? { id, kind: "agent-cli" as const, workspaceSlug: "test", command: "mock", pid: null, status: "running" as const, startedAt: "t" }
          : undefined
      ),
    })
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: "@test/review-app-explicit",
      dir: tmpDir,
      agents: [],
      workflows: [{ id: "review-wf-explicit-cwd", path: join(tmpDir, ".agentproto", "workflows", "review-wf-explicit-cwd", "WORKFLOW.md") }],
      unvalidatedAgentTools: [],
    })
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
      appRegistry,
    })

    writeFileSync(
      join(tmpDir, "entry.mjs"),
      `export default {
        name: "Review",
        id: "review-wf-explicit-cwd",
        description: "Review workflow.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [
          { id: "review", kind: "agent", adapter: "mock", prompt: () => "review it" },
        ],
      }`,
      "utf8",
    )
    const path = writeWorkflowMd(`---
name: Review
id: review-wf-explicit-cwd
description: Review workflow.
version: 0.1.0
entry: ./entry.mjs
inputs: {}
outputs: {}
steps:
  - id: review
    kind: agent
---
`)

    const explicitCwd = "/explicit/caller/cwd"
    const run = await runner.startFromFile({ path, cwd: explicitCwd })
    expect(run.cwd).toBe(explicitCwd)

    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("done")
    expect(spawnAgent.mock.calls[0]![0].cwd).toBe(explicitCwd)
  })

  it("kind: gate — emits workflow:gate-report on the session bus and records it on the run's step (AIP-15 P3)", async () => {
    const bus = createSessionEventBus()
    const gateReportEvents: unknown[] = []
    bus.on("workflow:gate-report", (ev) => gateReportEvents.push(ev))
    const registry = makeMockRegistry()
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
    })

    const path = writeWorkflowMd(`---
name: Gate
id: gate-wf
description: A single passing gate step.
version: 0.1.0
inputs: {}
outputs: {}
steps:
  - id: g
    kind: gate
    command: node
    args: ["-e", "console.log(JSON.stringify({checked:42}))"]
---
`)

    const run = await runner.startFromFile({ path })

    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 200 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 20))
      final = runner.status(run.runId)
    }

    expect(final?.status).toBe("done")
    expect(gateReportEvents).toHaveLength(1)
    expect(gateReportEvents[0]).toMatchObject({
      runId: run.runId,
      stepId: "g",
      ok: true,
      exitCode: 0,
      report: { checked: 42 },
      attempt: 1,
    })
    // AIP-58 §5 / F28: `collectStaticSteps` now surfaces a `gate` step as a
    // real row too (not just agent steps) — `onGateReport`'s best-effort
    // `RoutineStepState.gateReport` sync finds it here.
    expect(final?.stages[0]?.steps).toHaveLength(1)
    expect(final?.stages[0]?.steps[0]?.label).toBe("g")
    expect(final?.stages[0]?.steps[0]?.gateReport).toMatchObject({ ok: true, exitCode: 0, report: { checked: 42 } })
  })

  it("reports progressive step status updates during execution (not all-pending until done)", async () => {
    const bus = createSessionEventBus()
    const statusSnapshots: Array<{ step1: string; step2: string }> = []
    let step1Started = false
    let step2Started = false

    const registry = makeMockRegistry({
      spawnAgent: vi.fn((input) => {
        const id = input.label === "step1" ? "sess_1" : "sess_2"
        if (input.label === "step1") step1Started = true
        if (input.label === "step2") step2Started = true
        return {
          id,
          kind: "agent-cli" as const,
          workspaceSlug: "test",
          command: "mock",
          pid: null,
          status: "running" as const,
          startedAt: new Date().toISOString(),
          cwd: input.cwd,
        }
      }),
      sendPrompt: vi.fn(async (sessionId: string) => {
        // Delay to allow status checks during execution
        await new Promise(res => setTimeout(res, 50))
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      }),
      get: vi.fn((id) => ({ id, kind: "agent-cli" as const, workspaceSlug: "test", command: "mock", pid: null, status: "running" as const, startedAt: "t" })),
    })

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
    })

    const run = await runner.start({
      workflowId: "progress-test",
      stages: [
        {
          steps: [
            { label: "step1", adapter: "mock", prompt: "task 1" },
            { label: "step2", adapter: "mock", prompt: "task 2" },
          ],
        },
      ],
    })

    // Poll and capture status snapshots
    const terminal = new Set(["done", "failed", "cancelled"])
    for (let i = 0; i < 100; i++) {
      await new Promise(res => setTimeout(res, 10))
      const current = runner.status(run.runId)
      if (!current) break

      const step1Status = current.stages[0]?.steps.find(s => s.label === "step1")?.status ?? "unknown"
      const step2Status = current.stages[0]?.steps.find(s => s.label === "step2")?.status ?? "unknown"

      statusSnapshots.push({ step1: step1Status, step2: step2Status })

      if (terminal.has(current.status)) break
    }

    const final = runner.status(run.runId)
    expect(final?.status).toBe("done")

    // Verify we saw progressive updates, not just all-pending then all-done
    const hasRunningStep = statusSnapshots.some(s => s.step1 === "running" || s.step2 === "running")
    expect(hasRunningStep).toBe(true)

    // Final state should have both done
    expect(final?.stages[0]?.steps[0]?.status).toBe("done")
    expect(final?.stages[0]?.steps[1]?.status).toBe("done")

    // Both steps should have endedAt timestamps
    expect(final?.stages[0]?.steps[0]?.endedAt).toBeDefined()
    expect(final?.stages[0]?.steps[1]?.endedAt).toBeDefined()
  })
})

// ── Agent step `model` field (PR-G1) ─────────────────────────────────

describe("WorkflowRunner agent step model", () => {
  const terminal = new Set(["done", "failed", "cancelled"])

  async function runToTerminal(
    runner: ReturnType<typeof createWorkflowRunner>,
    runId: string,
  ) {
    let final = runner.status(runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(runId)
    }
    return final
  }

  function makeModelCapturingSetup(started: Array<{ adapter: string; args: Record<string, unknown> }>) {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry({
      sendPrompt: vi.fn(async (sessionId: string) => {
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      }),
    })
    const resolveAgentAdapter: AgentAdapterResolver = vi.fn(async (slug: string) => ({
      startSession: async (args: Record<string, unknown>) => {
        started.push({ adapter: slug, args })
        return {
          sessionId: `sess_adapter_${started.length}`,
          send: async function* () {},
          cancel: async () => {},
          close: async () => {},
        }
      },
      commandPreview: "mock-adapter",
    }))
    const runner = createRunner({ registry, sessionEvents: bus, resolveAgentAdapter })
    return { runner }
  }

  it("threads a step's model onto the adapter startSession (same semantics as agent_start.model)", async () => {
    const started: Array<{ adapter: string; args: Record<string, unknown> }> = []
    const { runner } = makeModelCapturingSetup(started)

    const run = await runner.start({
      workflowId: "step-model",
      stages: [{ steps: [{ label: "review", adapter: "mock", model: "openrouter/z-ai/glm-5.3-flash", prompt: "go" }] }],
    })
    const final = await runToTerminal(runner, run.runId)

    expect(final?.status).toBe("done")
    expect(started).toHaveLength(1)
    expect(started[0]?.adapter).toBe("mock")
    expect(started[0]?.args.model).toBe("openrouter/z-ai/glm-5.3-flash")
  })

  it("an omitted model leaves the spawn untouched (zero-diff default)", async () => {
    const started: Array<{ adapter: string; args: Record<string, unknown> }> = []
    const { runner } = makeModelCapturingSetup(started)

    const run = await runner.start({
      workflowId: "no-model",
      stages: [{ steps: [{ label: "review", adapter: "mock", prompt: "go" }] }],
    })
    const final = await runToTerminal(runner, run.runId)

    expect(final?.status).toBe("done")
    expect(started).toHaveLength(1)
    expect(started[0]?.args.model).toBeUndefined()
  })
})

