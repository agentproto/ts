/**
 * A5 of the AIP-53 data-plan work ("donnees des apps configurables"): the
 * app's RESOLVED data dir reaches everything that runs for the app.
 *
 *   - a workflow run owned by an installed app stamps
 *     `AGENTPROTO_APP_DATA_DIR` on its agent-step sessions' env (the same
 *     path the `app_data_*` plane resolves against);
 *   - `resolveWorkflowToolHostEnv` turns the owning app of a workflow into
 *     the `hostEnv` its `kind:"tool"` steps dispatch with, and its
 *     `kind:"gate"` steps spawn with.
 *
 * The service and `app_run` halves of the same exposure have their own
 * tests: app-services-launcher.test.ts (a real service process reading the
 * variable), app-service-process.test.ts (the spawn env stamp) and
 * app-tools.test.ts (`app_run`'s session env).
 */

import { describe, it, expect, vi, afterEach } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { compileWorkflow, type GateStep } from "@agentproto/workflow-runtime"
import { defineWorkflow } from "@agentproto/workflow"
import { resolveWorkflowToolHostEnv } from "../apps/tools.js"
import { createWorkflowRunner } from "../orchestration/workflow-runner.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createAppRegistry } from "../apps/registry.js"
import { APP_DATA_DIR_ENV, APP_DATA_DIR_META_KEY, type SessionsRegistry, type SessionDescriptor } from "../sessions/sessions.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import type { SessionEventBus } from "../sessions/event-bus.js"

const APP_ID = "@test/env-app"
const WORKFLOW_ID = "env-wf"

let bus: SessionEventBus

function makeMockRegistry(spawnAgentInputs: Array<Record<string, unknown>>): SessionsRegistry {
  const descriptors = new Map<string, SessionDescriptor>()
  return {
    spawn: vi.fn(),
    register: vi.fn(),
    spawnAgent: vi.fn((input: Record<string, unknown>) => {
      spawnAgentInputs.push(input)
      const id = "sess_step"
      descriptors.set(id, {
        id,
        kind: "agent-cli",
        workspaceSlug: "test",
        command: "mock",
        pid: null,
        status: "running",
        startedAt: new Date().toISOString(),
        cwd: input.cwd as string,
      })
      return descriptors.get(id)!
    }),
    spawnPty: vi.fn(),
    sendPrompt: vi.fn(async (_sessionId: string) => {
      bus.emit({ type: "session:turn-end", sessionId: _sessionId, awaitingInput: false, ts: "t" })
    }),
    enqueuePrompt: vi.fn(),
    list: vi.fn(() => [] as SessionDescriptor[]),
    get: vi.fn((id: string) => descriptors.get(id)),
    attach: vi.fn(() => null),
    attachPty: vi.fn(() => null),
    findByIdOrName: vi.fn((q: string) => descriptors.get(q)),
    writeTerminalInput: vi.fn(() => false),
    readTerminalOutput: vi.fn(async () => ({ lines: [], nextCursor: 0 })),
    tailLines: vi.fn(async () => ({ lines: [], nextCursor: 0, skipped: 0 })),
    kill: vi.fn(),
    forget: vi.fn(),
    shutdown: vi.fn(),
  } as unknown as SessionsRegistry
}

/** A mock adapter whose startSession records the options it was spawned with. */
function makeRecordingAdapter(startCalls: Array<Record<string, unknown>>): AgentAdapterResolver {
  return vi.fn(async (_slug: string) => ({
    startSession: async (opts: Record<string, unknown>) => {
      startCalls.push(opts)
      return {
        sessionId: "adapter_step",
        send: async function* () {},
        cancel: async () => {},
        close: async () => {},
      }
    },
    commandPreview: "mock-adapter",
  })) as unknown as AgentAdapterResolver
}

// Same harness constraint as workflow-app-ledger.test.ts: entry.mjs is
// dynamically imported by the loader, so the temp dir must live under the
// package root (gitignored node_modules/) to stay in Vite's fs.allow.
const inRootTmpBase = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules")

let tmpDir: string
afterEach(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

function setupApp(workflowPath: string) {
  const appRegistry = createAppRegistry()
  appRegistry.upsertApp({
    appId: APP_ID,
    dir: tmpDir,
    dataDir: join(tmpDir, "app-data"),
    agents: [],
    workflows: [{ id: WORKFLOW_ID, path: workflowPath }],
    unvalidatedAgentTools: [],
  })
  return appRegistry
}

describe("workflow agent-step sessions carry the app's data dir (AIP-53 data plan, lot A5)", () => {
  it("stamps AGENTPROTO_APP_DATA_DIR on the step session's env and meta.appDataDir on its descriptor", async () => {
    tmpDir = mkdtempSync(join(inRootTmpBase, ".app-data-env-test-"))
    bus = createSessionEventBus()
    const appRegistry = setupApp(join(tmpDir, "WORKFLOW.md"))

    writeFileSync(
      join(tmpDir, "entry.mjs"),
      `export default {
        name: "Env",
        id: "${WORKFLOW_ID}",
        description: "One agent step.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [{ id: "prep", kind: "agent", adapter: "mock", prompt: () => "prep" }],
      }`,
      "utf8",
    )
    writeFileSync(
      join(tmpDir, "WORKFLOW.md"),
      `---
name: Env
id: ${WORKFLOW_ID}
description: One agent step.
version: 0.1.0
entry: ./entry.mjs
inputs: {}
outputs: {}
steps:
  - id: prep
    kind: agent
---
`,
      "utf8",
    )

    const startCalls: Array<Record<string, unknown>> = []
    const spawnAgentInputs: Array<Record<string, unknown>> = []
    const runner = createWorkflowRunner({
      registry: makeMockRegistry(spawnAgentInputs),
      sessionEvents: bus,
      resolveAgentAdapter: makeRecordingAdapter(startCalls),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
      appRegistry,
    })

    const run = await runner.startFromFile({ path: join(tmpDir, "WORKFLOW.md") })
    expect(run.appId).toBe(APP_ID)

    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 200 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 20))
      final = runner.status(run.runId)
    }
    expect(final?.status).toBe("done")

    // The step session's env: identity vars + the owning app's RESOLVED data
    // dir, exactly the value the app_data_* plane resolves against.
    expect(startCalls).toHaveLength(1)
    const env = (startCalls[0]?.env ?? {}) as Record<string, string>
    expect(env[APP_DATA_DIR_ENV]).toBe(join(tmpDir, "app-data"))
    // The descriptor's meta twin, so a restart can re-assert it.
    expect(spawnAgentInputs).toHaveLength(1)
    const meta = (spawnAgentInputs[0]?.meta ?? {}) as Record<string, string>
    expect(meta[APP_DATA_DIR_META_KEY]).toBe(join(tmpDir, "app-data"))
  })

  it("a run no installed app owns gets no data dir in its step sessions' env", async () => {
    tmpDir = mkdtempSync(join(inRootTmpBase, ".app-data-env-orphan-"))
    bus = createSessionEventBus()

    writeFileSync(
      join(tmpDir, "entry.mjs"),
      `export default {
        name: "Orphan",
        id: "orphan-wf",
        description: "One agent step, no owning app.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [{ id: "prep", kind: "agent", adapter: "mock", prompt: () => "prep" }],
      }`,
      "utf8",
    )
    writeFileSync(
      join(tmpDir, "WORKFLOW.md"),
      `---
name: Orphan
id: orphan-wf
description: One agent step, no owning app.
version: 0.1.0
entry: ./entry.mjs
inputs: {}
outputs: {}
steps:
  - id: prep
    kind: agent
---
`,
      "utf8",
    )

    const startCalls: Array<Record<string, unknown>> = []
    const spawnAgentInputs: Array<Record<string, unknown>> = []
    const runner = createWorkflowRunner({
      registry: makeMockRegistry(spawnAgentInputs),
      sessionEvents: bus,
      resolveAgentAdapter: makeRecordingAdapter(startCalls),
      compileWorkflow: (handle) => compileWorkflow(handle, { tools: {}, candidates: [] }),
    })

    const run = await runner.startFromFile({ path: join(tmpDir, "WORKFLOW.md") })
    expect(run.appId).toBeUndefined()

    const terminal = new Set(["done", "failed", "cancelled"])
    let final = runner.status(run.runId)
    for (let i = 0; i < 200 && final && !terminal.has(final.status); i++) {
      await new Promise(res => setTimeout(res, 20))
      final = runner.status(run.runId)
    }
    expect(final?.status).toBe("done")

    expect(startCalls).toHaveLength(1)
    const env = (startCalls[0]?.env ?? {}) as Record<string, string>
    expect(APP_DATA_DIR_ENV in env).toBe(false)
  })
})

describe("resolveWorkflowToolHostEnv (AIP-53 data plan, lot A5)", () => {
  it("maps the owning installed app to its resolved data dir, by workflow id and by WORKFLOW.md path", () => {
    tmpDir = mkdtempSync(join(inRootTmpBase, ".app-data-env-hostenv-"))
    const appRegistry = createAppRegistry()
    const dataDir = join(tmpDir, "app-data")
    appRegistry.upsertApp({
      appId: APP_ID,
      dir: tmpDir,
      dataDir,
      agents: [],
      workflows: [{ id: WORKFLOW_ID, path: join(tmpDir, "WORKFLOW.md") }],
      unvalidatedAgentTools: [],
    })

    // By workflow id (a workflow_start run, no file of its own).
    expect(resolveWorkflowToolHostEnv(appRegistry, WORKFLOW_ID)).toEqual({
      [APP_DATA_DIR_ENV]: dataDir,
    })
    // By the run's own WORKFLOW.md path, resolved through the app root.
    mkdirSync(join(tmpDir, ".agentproto"), { recursive: true })
    writeFileSync(join(tmpDir, ".agentproto", "APP.md"), "---\nschema: app/v1\n---\n", "utf8")
    expect(resolveWorkflowToolHostEnv(appRegistry, "unknown-wf", join(tmpDir, "WORKFLOW.md"))).toEqual({
      [APP_DATA_DIR_ENV]: dataDir,
    })
    // A workflow no installed app owns compiles without a hostEnv.
    expect(resolveWorkflowToolHostEnv(appRegistry, "unknown-wf")).toBeUndefined()
    // A WORKFLOW.md outside every installed app dir (the temp root, which
    // no app claims) resolves to no owner either.
    expect(resolveWorkflowToolHostEnv(appRegistry, "unknown-wf", join(tmpdir(), "app-data-env-elsewhere", "WORKFLOW.md"))).toBeUndefined()
  })

  it("compiles a gate step with the owning app's data dir, and without one for a workflow no app owns", () => {
    tmpDir = mkdtempSync(join(inRootTmpBase, ".app-data-env-gate-"))
    const appRegistry = createAppRegistry()
    const dataDir = join(tmpDir, "app-data")
    appRegistry.upsertApp({
      appId: APP_ID,
      dir: tmpDir,
      dataDir,
      agents: [],
      workflows: [{ id: WORKFLOW_ID, path: join(tmpDir, "WORKFLOW.md") }],
      unvalidatedAgentTools: [],
    })
    const gateWorkflow = (id: string) =>
      defineWorkflow({
        name: "Gate",
        id,
        description: "A single gate step.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [{ id: "g", kind: "gate", command: "node" }],
      })
    const compileFor = (id: string) =>
      compileWorkflow(gateWorkflow(id), {
        tools: {},
        candidates: [],
        hostEnv: { ...resolveWorkflowToolHostEnv(appRegistry, id) },
      })
    expect((compileFor(WORKFLOW_ID).steps[0] as GateStep).hostEnv).toEqual({ [APP_DATA_DIR_ENV]: dataDir })
    expect(compileFor("unknown-wf").steps[0]).not.toHaveProperty("hostEnv")
  })
})
