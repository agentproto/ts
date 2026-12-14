/**
 * AIP-58 §5 event log — host-level harness (P3a), plus §2 liveness (P3b).
 *
 * The lower-level conformance harness
 * (`@agentproto/workflow-runtime`'s `aip58-conformance.test.ts`) drives V1/
 * V2/V8 straight against `runWorkflow` with no host and no event log (that
 * layer is transport/host-agnostic — it doesn't know what "a run" is). This
 * file drives the SAME three vectors through the real `createWorkflowRunner`
 * (the host that actually owns `~/.agentproto/runs/<runId>/events.jsonl`)
 * and asserts the resulting event log's `type` sequence matches each
 * vector's own `expected.events` exactly — proving the host-written log,
 * not just the outcome rule underneath it, is wired correctly.
 *
 * Also covers F28 (`workflow_status` showing one opaque "workflow" step
 * instead of the real ones) — every leaf step kind, and map fan-out items
 * (`<id>[<index>]`), now show up in `run.stages`.
 *
 * V4/V6 (P3b, added below) drive the two liveness rules `createWorkflowRunner`
 * itself owns: V4 is `loadRuns`'s host-restart check (a fresh runner
 * instance IS a restart, by construction — the test writes each scenario's
 * "before" state straight to `persistPath` and constructs a new runner on
 * top of it) and V6 is `sweep()`'s independent owner-lease check (an owner
 * dying WITHOUT a daemon restart — the test keeps ONE runner instance alive
 * across a fake-clock jump, since a fresh instance would trip the V4 rule
 * instead of the one V6 is actually testing).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { z } from "zod"
import { defineTool } from "@agentproto/tool"
import { defineDriver, implementTool } from "@agentproto/driver"
import { compileWorkflow, StepOutcomeError } from "@agentproto/workflow-runtime"
import { createWorkflowRunner, type WorkflowRun } from "../orchestration/workflow-runner.js"
import { compactWorkflowRunStatus, COMPACT_ERROR_MAX_CHARS } from "../orchestration/orchestration-tools.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { SessionsRegistry, SessionDescriptor } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"

const __dirname = dirname(fileURLToPath(import.meta.url))
const VECTORS_DIR = join(__dirname, "../../../../specs/resources/aip-58/draft/vectors")

function loadVector(file: string): { expected: { events: string[] } } {
  return JSON.parse(readFileSync(join(VECTORS_DIR, file), "utf8")) as { expected: { events: string[] } }
}


// Runners persist asynchronously (temp file + rename); a test that removes
// its tmp dir before those writes land fails with ENOTEMPTY. Every runner is
// tracked so afterEach can drain it first.
const liveRunners: Array<ReturnType<typeof createWorkflowRunner>> = []
function createRunner(...args: Parameters<typeof createWorkflowRunner>): ReturnType<typeof createWorkflowRunner> {
  const runner = createWorkflowRunner(...args)
  liveRunners.push(runner)
  return runner
}
async function drainRunners(): Promise<void> {
  await Promise.all(liveRunners.splice(0).map(r => r.flush()))
}

function makeMockRegistry(overrides: Partial<SessionsRegistry> = {}): SessionsRegistry {
  const descriptors = new Map<string, SessionDescriptor>()
  return {
    spawnAgent: (input: { cwd: string; label?: string }) => {
      const id = `sess_${Math.random().toString(36).slice(2, 8)}`
      const desc = {
        id,
        kind: "agent-cli" as const,
        workspaceSlug: "test",
        command: "mock",
        pid: null,
        status: "running" as const,
        startedAt: new Date().toISOString(),
        cwd: input.cwd,
        label: input.label,
      }
      descriptors.set(id, desc)
      return desc
    },
    sendPrompt: async () => {},
    get: (id: string) => descriptors.get(id),
    ...overrides,
  } as unknown as SessionsRegistry
}

function makeMockAdapter(): AgentAdapterResolver {
  return (async () => ({
    startSession: async () => ({
      sessionId: `adapter_${Math.random().toString(36).slice(2, 6)}`,
      send: async function* () {},
      cancel: async () => {},
      close: async () => {},
    }),
    commandPreview: "mock-adapter",
  })) as unknown as AgentAdapterResolver
}

describe("AIP-58 §5 event log (host-level, vectors V1/V2/V8)", () => {
  let tmpDir: string
  let persistPath: string
  let runsRoot: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "aip58-events-"))
    persistPath = join(tmpDir, "workflow-runs.json")
    runsRoot = join(tmpDir, "runs")
  })

  afterEach(async () => {
    await drainRunners()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it("V1 — invalid input rejected before dispatch: run.created, run.failed ONLY (no run.started, no step.started)", async () => {
    const vector = loadVector("v1-invalid-input.json")
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persist: true,
      persistPath,
      runsRoot,
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
    })

    const path = join(tmpDir, "WORKFLOW.md")
    writeFileSync(
      path,
      `---
name: Pricing brief
id: pricing-brief
description: Requires a productUrl.
version: 1.0.0
inputs:
  type: object
  properties:
    productUrl: { type: string }
  required: ["productUrl"]
outputs: {}
steps:
  - id: fetch
    kind: tool
    tool: demo.noop
---
`,
      "utf8",
    )

    const run = await runner.startFromFile({ path, input: {} })
    expect(run.status).toBe("failed")
    expect(run.errorCode).toBe("invalid-input")

    const events = runner.events(run.runId)
    expect(events?.map(e => e.type)).toEqual(vector.expected.events)
    expect(events?.map(e => e.type)).toEqual(["run.created", "run.failed"])
  })

  it("V2 — agent step signals run.requestInput: run.created, run.started, step.started, step.suspended, run.suspended", async () => {
    const vector = loadVector("v2-suspended-input-required.json")
    const bus = createSessionEventBus()
    let runner!: ReturnType<typeof createWorkflowRunner>
    let requested = false
    const registry = makeMockRegistry({
      sendPrompt: async (sessionId: string) => {
        if (!requested) {
          requested = true
          runner.recordInputRequest(sessionId, { prompt: "what tone?", schema: { type: "object" } })
        }
        bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      },
    })
    runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persist: true,
      persistPath,
      runsRoot,
    })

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

    const events = runner.events(run.runId)
    expect(events?.map(e => e.type)).toEqual(vector.expected.events)
    expect(events?.map(e => e.type)).toEqual([
      "run.created",
      "run.started",
      "step.started",
      "step.suspended",
      "run.suspended",
    ])
    expect(events?.every(e => e.runId === run.runId)).toBe(true)
    expect(events?.map(e => e.seq)).toEqual([1, 2, 3, 4, 5])
  })

  it("V8 — a step fails { code: missing-output }: run.created, run.started, step.started, step.failed, run.failed", async () => {
    const vector = loadVector("v8-heuristic-not-suspend.json")
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()

    // The outcome rule itself (turn-ends-without-signal ⇒ missing-output,
    // hinted) is P2's job and is already conformance-tested at the
    // workflow-runtime layer (aip58-conformance.test.ts's own V8 case). This
    // drives the SAME error class (StepOutcomeError) through a tool step so
    // the event log's reaction to it is exercised without re-deriving a full
    // agent-transcript simulation here.
    const failingTool = defineTool({
      id: "demo.question",
      description: "Always resolves missing-output, hinted — simulates V8's agent turn.",
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
    })
    const driver = defineDriver({
      id: "demo-question-driver",
      name: "Demo question driver",
      description: "Throws StepOutcomeError unconditionally.",
      kind: "builtin",
      implements: [{ tool: failingTool.id, version: "0.1.0" }],
      implementations: [
        implementTool(failingTool, () => {
          throw new StepOutcomeError(
            "draft",
            "missing-output",
            "step 'draft': missing-output — final message never matched outputSchema",
            "possible-input-request",
          )
        }),
      ],
    })

    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persist: true,
      persistPath,
      runsRoot,
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: { "demo.question": failingTool }, candidates: [driver] }),
    })

    const path = join(tmpDir, "WORKFLOW.md")
    writeFileSync(
      path,
      `---
name: Pricing brief
id: pricing-brief
description: A single step that always fails missing-output.
version: 1.0.0
inputs: {}
outputs: {}
steps:
  - id: draft
    kind: tool
    tool: demo.question
---
`,
      "utf8",
    )

    const run = await runner.startFromFile({ path })
    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }
    expect(final?.status).toBe("failed")
    expect(final?.errorCode).toBe("missing-output")
    expect(final?.stages[0]?.steps.find(s => s.label === "draft")?.hint).toBe("possible-input-request")

    const events = runner.events(run.runId)
    expect(events?.map(e => e.type)).toEqual(vector.expected.events)
    expect(events?.map(e => e.type)).toEqual([
      "run.created",
      "run.started",
      "step.started",
      "step.failed",
      "run.failed",
    ])
    const stepFailed = events?.find(e => e.type === "step.failed")
    expect(stepFailed?.stepId).toBe("draft")
    expect((stepFailed?.data as { code?: string })?.code).toBe("missing-output")
  })
  it("an agent step whose session dies mid-turn is re-spawned once: step.retrying, then step.succeeded", async () => {
    const bus = createSessionEventBus()
    const prompted: string[] = []
    const registry = makeMockRegistry({
      sendPrompt: async (sessionId: string) => {
        prompted.push(sessionId)
        // First session: the 2026-10-08 shape — ACP drops, row ends `killed`
        // with no endedReason. Second session: a normal turn.
        if (prompted.length === 1) bus.emit({ type: "session:exited", sessionId, status: "killed", ts: "t" })
        else bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
      },
      kill: () => true,
      archiveSession: () => ({ archived: true }) as SessionDescriptor,
    })
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      persist: true,
      persistPath,
      runsRoot,
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
    })
    const path = join(tmpDir, "WORKFLOW.md")
    writeFileSync(
      path,
      `---
name: Revise
id: revise
description: One agent step with a transport retry.
version: 1.0.0
inputs: {}
outputs: {}
steps:
  - id: apply-fact-fixes
    kind: agent
    adapter: mock
    prompt: fix the facts
    retry: { max_attempts: 2, backoff: fixed, initial_ms: 0 }
---
`,
      "utf8",
    )

    const run = await runner.startFromFile({ path })
    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }
    expect(final?.status).toBe("done")
    expect(prompted).toHaveLength(2)
    expect(prompted[0]).not.toBe(prompted[1])

    const events = runner.events(run.runId)
    expect(events?.map(e => e.type)).toEqual([
      "run.created",
      "run.started",
      "step.started",
      "step.retrying",
      "step.succeeded",
      "run.succeeded",
    ])
    const retrying = events?.find(e => e.type === "step.retrying")
    expect(retrying?.stepId).toBe("apply-fact-fixes")
    expect(retrying?.data).toMatchObject({ attempt: 2, maxAttempts: 2, sessionId: prompted[0], delayMs: 0 })
  })
})

describe("AIP-58 §2 liveness (host-level, vectors V4/V6)", () => {
  let tmpDir: string
  let persistPath: string
  let runsRoot: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "aip58-liveness-"))
    persistPath = join(tmpDir, "workflow-runs.json")
    runsRoot = join(tmpDir, "runs")
  })

  afterEach(async () => {
    await drainRunners()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  interface V4Scenario {
    label: string
    before: { status: string; suspendRecord?: { stepId: string; reason: string; since: string } }
    expected: {
      terminalState: string | null
      statusAfterReload?: string
      error?: { code: string }
      events: string[]
    }
  }

  function loadV4(): { scenarios: V4Scenario[] } {
    return JSON.parse(readFileSync(join(VECTORS_DIR, "v4-host-restart.json"), "utf8")) as {
      scenarios: V4Scenario[]
    }
  }

  it("V4 scenario A — a plain running run with no suspend record is failed host-interrupted on reload", () => {
    const scenarioA = loadV4().scenarios[0]!
    expect(scenarioA.label).toContain("no suspend record")

    // The "before" state, written straight to disk — constructing a runner
    // on top of it IS the reload/restart this vector is about.
    writeFileSync(
      persistPath,
      JSON.stringify([
        { runId: "run_a", workflowId: "wf", status: "running", startedAt: new Date().toISOString(), stages: [] },
      ]),
      "utf8",
    )

    const runner = createRunner({
      registry: makeMockRegistry(),
      sessionEvents: createSessionEventBus(),
      resolveAgentAdapter: makeMockAdapter(),
      persist: true,
      persistPath,
      runsRoot,
    })

    const run = runner.status("run_a")
    expect(run?.status).toBe(scenarioA.expected.terminalState)
    expect(run?.errorCode).toBe(scenarioA.expected.error!.code)

    const events = runner.events("run_a")
    expect(events?.map(e => e.type)).toEqual(scenarioA.expected.events)
  })

  it("V4 scenario B — a durably suspended run survives reload untouched, no run.failed event", () => {
    const scenarioB = loadV4().scenarios[1]!
    expect(scenarioB.label).toContain("suspended")

    writeFileSync(
      persistPath,
      JSON.stringify([
        {
          runId: "run_b",
          workflowId: "wf",
          status: "awaiting-input",
          startedAt: new Date().toISOString(),
          stages: [],
          awaitingSuspend: { stepId: "draft", since: new Date().toISOString(), reason: "input-required" },
        },
      ]),
      "utf8",
    )

    const runner = createRunner({
      registry: makeMockRegistry(),
      sessionEvents: createSessionEventBus(),
      resolveAgentAdapter: makeMockAdapter(),
      persist: true,
      persistPath,
      runsRoot,
    })

    // `scenarioB.expected.statusAfterReload` ("suspended") is the AIP-58 §5
    // event vocabulary; the runner's own internal status stays
    // "awaiting-input" (see run-event-log.ts's doc comment on the mapping) —
    // the vector's actual, checkable assertion is "unchanged from `before`".
    const run = runner.status("run_b")
    expect(run?.status).toBe("awaiting-input")
    expect(run?.awaitingSuspend).toEqual({ stepId: "draft", since: expect.any(String), reason: "input-required" })

    const events = runner.events("run_b")
    expect(events?.map(e => e.type)).toEqual(scenarioB.expected.events)
  })

  it("V6 — a run whose owner died (lease expired, no renewal, no host restart) is swept to failed orphaned", async () => {
    const vector = JSON.parse(readFileSync(join(VECTORS_DIR, "v6-orphaned.json"), "utf8")) as {
      expected: { terminalState: string; error: { code: string }; events: string[] }
    }

    let clock = new Date("2026-09-25T10:00:00.000Z")
    const runner = createRunner({
      registry: makeMockRegistry(),
      sessionEvents: createSessionEventBus(),
      resolveAgentAdapter: makeMockAdapter(),
      persist: true,
      persistPath,
      runsRoot,
      ownerId: "worker-7",
      leaseTtlMs: 30_000,
      now: () => clock,
    })

    // No `takeInputRequest`/turn-end override — the step's session never
    // signals completion, so the run stays genuinely "running" (mirrors the
    // vector's T0: `run.create`, `leaseHeldBy: "worker-7"`).
    const run = await runner.start({
      workflowId: "youtube-transcriber",
      stages: [{ steps: [{ label: "transcribe", adapter: "mock", prompt: "go" }] }],
    })
    expect(runner.status(run.runId)?.status).toBe("running")
    expect(runner.status(run.runId)?.lease?.ownerId).toBe("worker-7")

    // T0+5s: worker-7 is killed (no clean shutdown) — nothing to simulate,
    // the lease simply stops renewing from here. T0+31s: the 30s TTL has
    // expired with no renewal observed and the daemon never restarted (a
    // fresh `createWorkflowRunner` is deliberately NOT constructed here —
    // that would trip V4's host-restart rule instead of this one).
    clock = new Date(clock.getTime() + 31_000)
    const { orphaned } = runner.sweep()
    expect(orphaned).toEqual([run.runId])

    const final = runner.status(run.runId)
    expect(final?.status).toBe(vector.expected.terminalState)
    expect(final?.errorCode).toBe(vector.expected.error.code)
    expect(final?.lease).toBeUndefined()

    // Unlike V4's isolated single-event log, this run's log carries its
    // full history (run.created/run.started/step.started preceded the
    // sweep) — the vector's own `events: ["run.failed"]` names the event
    // THIS action adds, so the assertion checks the tail, not the whole log.
    const events = runner.events(run.runId)
    expect(events?.map(e => e.type).slice(-1)).toEqual(vector.expected.events)
  })
})

describe("AIP-58 §5 / F28 — workflow_status shows the REAL steps", () => {
  let tmpDir: string

  beforeEach(() => {
    // Rooted inside node_modules like workflow-runner.test.ts's own
    // startFromFile fixtures — vitest's module resolver refuses a dynamic
    // `import()` outside the project root, and a bare WORKFLOW.md with no
    // `entry.mjs` doesn't need it, but staying consistent avoids surprises.
    tmpDir = mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules", ".aip58-events-real-steps-"))
  })

  afterEach(async () => {
    await drainRunners()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function makeIdentityTool() {
    const tool = defineTool({
      id: "demo.identity",
      description: "Returns its input unchanged.",
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
    })
    const driver = defineDriver({
      id: "demo-identity-driver",
      name: "Identity",
      description: "Returns input verbatim.",
      kind: "builtin",
      implements: [{ tool: tool.id, version: "0.1.0" }],
      implementations: [implementTool(tool, ({ input }) => input)],
    })
    return { tool, driver }
  }

  it("a tool-only WORKFLOW.md shows its real step labels — never the opaque 'workflow' placeholder", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()
    const { tool, driver } = makeIdentityTool()
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: { "demo.identity": tool }, candidates: [driver] }),
    })

    const path = join(tmpDir, "WORKFLOW.md")
    writeFileSync(
      path,
      `---
name: Fetch then dedup
id: fetch-dedup
description: Two tool steps, no agent.
version: 0.1.0
inputs: {}
outputs: {}
steps:
  - id: fetch
    kind: tool
    tool: demo.identity
  - id: dedup
    kind: tool
    tool: demo.identity
---
`,
      "utf8",
    )

    const run = await runner.startFromFile({ path, input: {} })
    // The real steps are visible immediately, before execution even starts —
    // `collectStaticSteps` walks the compiled workflow up front.
    expect(run.stages[0]?.steps.map(s => s.label)).toEqual(["fetch", "dedup"])

    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }
    expect(final?.status).toBe("done")
    expect(final?.stages[0]?.steps.map(s => s.label)).toEqual(["fetch", "dedup"])
    expect(final?.stages[0]?.steps.every(s => s.status === "done")).toBe(true)
  })

  it("a map fan-out's per-item steps show up as '<id>[<index>]' — discovered dynamically", async () => {
    const bus = createSessionEventBus()
    const registry = makeMockRegistry()
    const { tool, driver } = makeIdentityTool()
    const runner = createRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: { "demo.identity": tool }, candidates: [driver] }),
    })

    const path = join(tmpDir, "WORKFLOW.md")
    writeFileSync(
      path,
      `---
name: Clean chunks
id: clean-chunks
description: Map over the input items, cleaning each.
version: 0.1.0
inputs:
  type: object
  properties:
    items: { type: array }
outputs: {}
steps:
  - id: clean
    kind: map
    over: $input.items
    steps:
      - id: clean
        kind: tool
        tool: demo.identity
---
`,
      "utf8",
    )

    const run = await runner.startFromFile({ path, input: { items: ["a", "b", "c"] } })
    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 100 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(run.runId)
    }
    expect(final?.status).toBe("done")
    expect(final?.stages[0]?.steps.map(s => s.label).sort()).toEqual(["clean[0]", "clean[1]", "clean[2]"])
    expect(final?.stages[0]?.steps.every(s => s.status === "done")).toBe(true)
    // No phantom "clean" (the map's own static id) or "clean__body" (the
    // synthetic multi-step-body wrapper — inapplicable here, single-step
    // body) row alongside the real per-item ones.
    expect(final?.stages[0]?.steps.some(s => s.label === "clean")).toBe(false)
  })

  async function waitTerminal(runner: ReturnType<typeof createWorkflowRunner>, runId: string): Promise<WorkflowRun | undefined> {
    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(runId)
    for (let i = 0; i < 200 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 10))
      final = runner.status(runId)
    }
    return final
  }

  it("F29/F30 — a failed run fails ONLY the step that failed, and compact caps the error", async () => {
    const { tool, driver } = makeIdentityTool()
    const boomTool = defineTool({
      id: "demo.boom",
      description: "Always throws a long stderr-like error.",
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
    })
    const stderr = `chrome exited 2: ${"x".repeat(2000)}`
    const boomDriver = defineDriver({
      id: "demo-boom-driver",
      name: "Boom",
      description: "Throws.",
      kind: "builtin",
      implements: [{ tool: boomTool.id, version: "0.1.0" }],
      implementations: [
        implementTool(boomTool, () => {
          throw new Error(stderr)
        }),
      ],
    })
    const runner = createRunner({
      registry: makeMockRegistry(),
      sessionEvents: createSessionEventBus(),
      resolveAgentAdapter: makeMockAdapter(),
      compileWorkflow: (handle) =>
        compileWorkflow(handle, {
          tools: { "demo.identity": tool, "demo.boom": boomTool },
          candidates: [driver, boomDriver],
        }),
    })

    const path = join(tmpDir, "WORKFLOW.md")
    writeFileSync(
      path,
      `---
name: Fetch then render
id: fetch-render
description: The middle step fails.
version: 0.1.0
inputs: {}
outputs: {}
steps:
  - id: fetch
    kind: tool
    tool: demo.identity
  - id: render
    kind: tool
    tool: demo.boom
  - id: publish
    kind: tool
    tool: demo.identity
---
`,
      "utf8",
    )

    const run = await runner.startFromFile({ path, input: {} })
    const final = await waitTerminal(runner, run.runId)
    expect(final?.status).toBe("failed")
    const byLabel = new Map(final!.stages[0]!.steps.map(s => [s.label, s]))
    // F29: the step that succeeded stays succeeded, with no error copied on.
    expect(byLabel.get("fetch")).toMatchObject({ status: "done" })
    expect(byLabel.get("fetch")?.error).toBeUndefined()
    expect(byLabel.get("render")).toMatchObject({ status: "failed" })
    expect(byLabel.get("render")?.error).toContain("chrome exited 2")
    // Never reached — not failed, not done.
    expect(byLabel.get("publish")?.status).toBe("pending")
    expect(byLabel.get("publish")?.error).toBeUndefined()

    // F30: compact never repeats the full stderr — run and step errors capped.
    const compact = compactWorkflowRunStatus(final!)
    const cap = COMPACT_ERROR_MAX_CHARS + 60
    expect(compact.error!.length).toBeLessThan(cap)
    expect(compact.error).toMatch(/pass full: true/)
    const compactSteps = compact.stages[0]!.steps
    expect(compactSteps.filter(s => s.error !== undefined).map(s => s.label)).toEqual(["render"])
    expect(compactSteps.find(s => s.label === "render")!.error!.length).toBeLessThan(cap)
    expect(JSON.stringify(compact).length).toBeLessThan(2_000)
    // Full status still carries everything.
    expect(final!.error).toContain("x".repeat(2000))
  })

  it("F31/F22 — branch arms aren't pre-listed, the untaken arm surfaces as skipped (row + step.skipped), steps read in execution order", async () => {
    const { tool, driver } = makeIdentityTool()
    const runner = createRunner({
      registry: makeMockRegistry(),
      sessionEvents: createSessionEventBus(),
      resolveAgentAdapter: makeMockAdapter(),
      persist: true,
      persistPath: join(tmpDir, "workflow-runs.json"),
      runsRoot: join(tmpDir, "runs"),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: { "demo.identity": tool }, candidates: [driver] }),
    })

    const path = join(tmpDir, "WORKFLOW.md")
    writeFileSync(
      path,
      `---
name: Transcribe
id: transcribe
description: fetch, map clean, then an optional pdf.
version: 0.1.0
inputs:
  type: object
  properties:
    items: { type: array }
    pdf: { type: boolean }
outputs: {}
steps:
  - id: fetch
    kind: tool
    tool: demo.identity
  - id: clean
    kind: map
    over: $input.items
    steps:
      - id: clean
        kind: tool
        tool: demo.identity
  - id: route
    kind: branch
    branches:
      - when: $input.pdf
        next: pdf-render
    default: skip-pdf
  - id: pdf-render
    kind: tool
    tool: demo.identity
  - id: skip-pdf
    kind: tool
    tool: demo.identity
---
`,
      "utf8",
    )

    const run = await runner.startFromFile({ path, input: { items: ["a", "b"], pdf: false } })
    // Up front: only the unconditional static step — no branch-arm rows.
    expect(run.stages[0]?.steps.map(s => s.label)).toEqual(["fetch"])

    const final = await waitTerminal(runner, run.runId)
    expect(final?.status).toBe("done")
    const rows = final?.stages[0]?.steps.map(s => `${s.label}:${s.status}`)
    expect(rows).toEqual(["fetch:done", "clean[0]:done", "clean[1]:done", "pdf-render:skipped", "skip-pdf:done"])
    const skippedEvents = runner.events(run.runId)?.filter(e => e.type === "step.skipped")
    expect(skippedEvents?.map(e => [e.stepId, e.data])).toEqual([
      ["pdf-render", { reason: "branch-not-taken", branchId: "route" }],
    ])

    // F22: the taken arm is exclusive — skip-pdf no longer runs after pdf-render.
    const pdfRun = await runner.startFromFile({ path, input: { items: ["a"], pdf: true } })
    const pdfFinal = await waitTerminal(runner, pdfRun.runId)
    expect(pdfFinal?.status).toBe("done")
    // Execution order: the untaken arm is marked skipped the moment the
    // branch decides — before the taken arm's step starts.
    expect(pdfFinal?.stages[0]?.steps.map(s => `${s.label}:${s.status}`)).toEqual([
      "fetch:done",
      "clean[0]:done",
      "skip-pdf:skipped",
      "pdf-render:done",
    ])
    const pdfEvents = runner.events(pdfRun.runId)?.map(e => (e.stepId ? `${e.type}:${e.stepId}` : e.type))
    expect(pdfEvents).toContain("step.skipped:skip-pdf")
    expect(pdfEvents).not.toContain("step.started:skip-pdf")
  })

  it("a tolerant fan-out: a failed item's step is `failed` with its error (step.failed), and a spawn circuit breaker skips the rest with the reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const runner = createRunner({
        registry: makeMockRegistry(),
        sessionEvents: createSessionEventBus(),
        // Every spawn fails: the adapter doesn't resolve.
        resolveAgentAdapter: (async () => null) as unknown as AgentAdapterResolver,
        persist: true,
        persistPath: join(tmpDir, "workflow-runs.json"),
        runsRoot: join(tmpDir, "runs"),
        compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
      })
      const path = join(tmpDir, "WORKFLOW.md")
      writeFileSync(
        path,
        `---
name: Review all
id: review-all
description: One agent turn per item, failures collected.
version: 0.1.0
inputs:
  type: object
  properties:
    items: { type: array }
outputs: {}
steps:
  - id: review
    kind: map
    over: $input.items
    onError: collect
    steps:
      - id: rev
        kind: agent
        adapter: nope
        prompt: review it
---
`,
        "utf8",
      )
      const run = await runner.startFromFile({ path, input: { items: [1, 2, 3, 4, 5, 6] } })
      const final = await waitTerminal(runner, run.runId)
      // Tolerant: the run itself still succeeds.
      expect(final?.status).toBe("done")
      const firstError = "step 'rev': agent spawn failed — adapter 'nope' not found"
      const rows = new Map(final!.stages[0]!.steps.map(s => [s.label, s]))
      for (const id of ["rev[0]", "rev[1]", "rev[2]"]) {
        expect(rows.get(id)).toMatchObject({ status: "failed", error: firstError })
      }
      for (const id of ["rev[3]", "rev[4]", "rev[5]"]) {
        expect(rows.get(id)).toMatchObject({ status: "skipped", skipReason: `circuit-open: ${firstError}` })
        expect(rows.get(id)?.error).toBeUndefined()
      }
      const events = runner.events(run.runId) ?? []
      expect(events.filter(e => e.type === "step.failed").map(e => [e.stepId, e.data])).toEqual([
        ["rev[0]", { message: firstError }],
        ["rev[1]", { message: firstError }],
        ["rev[2]", { message: firstError }],
      ])
      expect(events.filter(e => e.type === "step.skipped").map(e => [e.stepId, e.data])).toEqual(
        ["rev[3]", "rev[4]", "rev[5]"].map(id => [id, { reason: "circuit-open", branchId: "review", message: firstError }]),
      )
      expect(events.at(-1)?.type).toBe("run.succeeded")
    } finally {
      warn.mockRestore()
    }
  })

  it("#1421 cache hits — a replayed step gets ONE step.started/step.succeeded (cached), done with timestamps, in execution order", async () => {
    vi.stubEnv("HOME", tmpDir) // createFileStepCache's default dir is under homedir()
    try {
      const { tool, driver } = makeIdentityTool()
      const runner = createRunner({
        registry: makeMockRegistry(),
        sessionEvents: createSessionEventBus(),
        resolveAgentAdapter: makeMockAdapter(),
        persist: true,
        persistPath: join(tmpDir, "workflow-runs.json"),
        runsRoot: join(tmpDir, "runs"),
        compileWorkflow: (handle) => compileWorkflow(handle, { tools: { "demo.identity": tool }, candidates: [driver] }),
      })
      const path = join(tmpDir, "WORKFLOW.md")
      writeFileSync(
        path,
        `---
name: Cached fetch and clean
id: cached-fetch-clean
description: A cacheable fetch, then a cacheable map.
version: 0.1.0
inputs:
  type: object
  properties:
    items: { type: array }
outputs: {}
steps:
  - id: fetch
    kind: tool
    tool: demo.identity
    cacheable: true
  - id: clean
    kind: map
    over: $input.items
    steps:
      - id: clean
        kind: tool
        tool: demo.identity
        cacheable: true
---
`,
        "utf8",
      )
      const runToEnd = async () => {
        const run = await runner.startFromFile({ path, input: { items: ["a", "b"] }, cacheKey: "p3b-cache-replay" })
        return { runId: run.runId, final: await waitTerminal(runner, run.runId) }
      }

      const first = await runToEnd()
      expect(first.final?.status).toBe("done")
      expect(first.final?.stages[0]?.steps.every(s => s.cached === undefined)).toBe(true)

      const replay = await runToEnd()
      const steps = replay.final!.stages[0]!.steps
      expect(replay.final?.status).toBe("done")
      expect(steps.map(s => s.label)).toEqual(["fetch", "clean[0]", "clean[1]"])
      for (const s of steps) {
        expect(s).toMatchObject({ status: "done", cached: true })
        expect(s.startedAt).toBeTruthy()
        expect(s.endedAt).toBeTruthy()
        expect(Date.parse(s.endedAt!)).toBeGreaterThanOrEqual(Date.parse(s.startedAt!))
      }

      const events = runner.events(replay.runId) ?? []
      for (const label of ["fetch", "clean[0]", "clean[1]"]) {
        const mine = events.filter(e => e.stepId === label)
        expect(mine.map(e => e.type)).toEqual(["step.started", "step.succeeded"])
        expect(mine.every(e => (e.data as { cached?: boolean }).cached === true)).toBe(true)
      }
      expect(events.at(-1)?.type).toBe("run.succeeded")
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("F34 — a RUNNING agent step exposes its sessionId as soon as the session is spawned", async () => {
    const registry = makeMockRegistry()
    const runner = createRunner({
      registry,
      sessionEvents: createSessionEventBus(),
      resolveAgentAdapter: makeMockAdapter(),
    })
    // The step's session never signals turn-end — the run stays running.
    const run = await runner.start({
      workflowId: "wf",
      stages: [{ steps: [{ label: "clean", adapter: "mock", prompt: "go" }] }],
    })
    let step = runner.status(run.runId)?.stages[0]?.steps[0]
    for (let i = 0; i < 100 && step?.sessionId === undefined; i++) {
      await new Promise(res => setTimeout(res, 10))
      step = runner.status(run.runId)?.stages[0]?.steps[0]
    }
    expect(runner.status(run.runId)?.status).toBe("running")
    expect(step?.status).toBe("running")
    expect(step?.sessionId).toMatch(/^sess_/)
    expect(registry.get(step!.sessionId!)).toBeDefined()
    runner.cancel(run.runId)
  })

  it("F34b — an agent step whose session is still booting reads as `spawning`, then clears once it attaches", async () => {
    let releaseBoot!: () => void
    const booted = new Promise<void>(res => { releaseBoot = res })
    const resolveAgentAdapter = (async () => ({
      startSession: async () => {
        await booted
        return {
          sessionId: "adapter_slow",
          send: async function* () {},
          cancel: async () => {},
          close: async () => {},
        }
      },
      commandPreview: "mock-adapter",
    })) as unknown as AgentAdapterResolver
    const runner = createRunner({
      registry: makeMockRegistry(),
      sessionEvents: createSessionEventBus(),
      resolveAgentAdapter,
    })
    const run = await runner.start({
      workflowId: "wf",
      stages: [{ steps: [{ label: "summarize", adapter: "mock", prompt: "go" }] }],
    })
    const stepNow = () => runner.status(run.runId)?.stages[0]?.steps[0]
    await vi.waitFor(() => expect(stepNow()?.phase).toBe("spawning"))
    expect(stepNow()).toMatchObject({ status: "running" })
    expect(stepNow()?.sessionId).toBeUndefined()

    releaseBoot()
    await vi.waitFor(() => expect(stepNow()?.sessionId).toMatch(/^sess_/))
    expect(stepNow()?.phase).toBeUndefined()
    runner.cancel(run.runId)
  })

  it("F34b — `phase: \"spawning\"` also shows through `startFromFile` (the WORKFLOW.md / workflow_run_file path), not just `start()`", async () => {
    let releaseBoot!: () => void
    const booted = new Promise<void>(res => { releaseBoot = res })
    const resolveAgentAdapter = (async () => ({
      startSession: async () => {
        await booted
        return {
          sessionId: "adapter_slow_file",
          send: async function* () {},
          cancel: async () => {},
          close: async () => {},
        }
      },
      commandPreview: "mock-adapter",
    })) as unknown as AgentAdapterResolver
    const runner = createRunner({
      registry: makeMockRegistry(),
      sessionEvents: createSessionEventBus(),
      resolveAgentAdapter,
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
    })

    const path = join(tmpDir, "WORKFLOW.md")
    writeFileSync(
      path,
      `---
name: Pricing brief
id: pricing-brief
description: A single slow-booting agent step.
version: 1.0.0
inputs: {}
outputs: {}
steps:
  - id: summarize
    kind: agent
    adapter: mock
    prompt: go
---
`,
      "utf8",
    )

    const run = await runner.startFromFile({ path })
    const stepNow = () => runner.status(run.runId)?.stages[0]?.steps[0]
    await vi.waitFor(() => expect(stepNow()?.phase).toBe("spawning"))
    expect(stepNow()).toMatchObject({ status: "running" })
    expect(stepNow()?.sessionId).toBeUndefined()

    releaseBoot()
    await vi.waitFor(() => expect(stepNow()?.sessionId).toMatch(/^sess_/))
    expect(stepNow()?.phase).toBeUndefined()
    runner.cancel(run.runId)
  })
})
