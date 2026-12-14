/**
 * App boundary (L5) through the workflow runner: an agent step of a workflow
 * owned by an installed app is spawned with fs zones — the app source
 * read-only, the run workspace (`$run.workspace`) and the app data dir
 * writable — and a workflow with no owning app is unaffected.
 */

import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import { resolveCommandSandbox } from "@agentproto/command-sandbox"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { boundaryFromMeta } from "../apps/boundary.js"
import { createAppRegistry } from "../apps/registry.js"
import type { AgentAdapterResolver } from "../http/http-server.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import type { SessionDescriptor, SessionsRegistry } from "../sessions/sessions.js"
import { createWorkflowRunner } from "../orchestration/workflow-runner.js"
import { registerAppWorkspace } from "../apps/workspace.js"

let tmp: string

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "app-boundary-wf-"))
})
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function fixture(caps: { supportsFsZones?: boolean; supportsHostContextIsolation?: boolean }) {
  const bus = createSessionEventBus()
  const spawned: Array<{ cwd?: string; meta?: Record<string, string> }> = []
  const startSession = vi.fn(async (_o: Record<string, unknown>) => ({
    sessionId: "adapter_1",
    send: async function* () {},
    cancel: async () => {},
    close: async () => {},
  }))
  const resolveAgentAdapter: AgentAdapterResolver = vi.fn(async () => ({
    startSession,
    commandPreview: "mock",
    ...caps,
  }))
  const descriptors = new Map<string, SessionDescriptor>()
  const registry = {
    spawnAgent: vi.fn((input: { cwd?: string; meta?: Record<string, string> }) => {
      const id = `sess_${spawned.length}`
      spawned.push(input)
      const desc = {
        id,
        kind: "agent-cli",
        workspaceSlug: "test",
        command: "mock",
        pid: null,
        status: "running",
        startedAt: new Date().toISOString(),
        cwd: input.cwd,
        ...(input.meta ? { meta: input.meta } : {}),
      } as SessionDescriptor
      descriptors.set(id, desc)
      return desc
    }),
    sendPrompt: vi.fn(async (sessionId: string) => {
      bus.emit({ type: "session:turn-end", sessionId, awaitingInput: false, ts: "t" })
    }),
    get: vi.fn((id: string) => descriptors.get(id)),
    kill: vi.fn(),
    archiveSession: vi.fn(),
  } as unknown as SessionsRegistry
  return { bus, registry, startSession, resolveAgentAdapter, spawned }
}

function writeApp(appDir: string, workflowId: string): string {
  mkdirSync(join(appDir, ".agentproto", "workflows", workflowId), { recursive: true })
  writeFileSync(
    join(appDir, "entry.mjs"),
    `export default {
      name: "T", id: "${workflowId}", description: "d", version: "0.1.0", inputs: {}, outputs: {},
      steps: [{ id: "extract", kind: "agent", adapter: "mock", prompt: () => "go" }],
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

async function runToEnd(runner: ReturnType<typeof createWorkflowRunner>, runId: string) {
  const terminal = new Set(["done", "failed", "cancelled"])
  let s = runner.status(runId)
  for (let i = 0; i < 300 && s && !terminal.has(s.status); i++) {
    await new Promise(r => setTimeout(r, 10))
    s = runner.status(runId)
  }
  // A terminal run can still have its last app-ledger append in flight
  // (terminal status is persisted before the ledger drain): wait for it, or
  // afterEach's rmSync races its mkdir into data/state (ENOTEMPTY).
  await runner.flushAppLedgers()
  return s
}

describe("workflow agent step of an installed app", () => {
  it("lands in the app's own workspace when registered, and an explicit cwd wins", async () => {
    const { bus, registry, resolveAgentAdapter, spawned } = fixture({})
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
      registry,
      sessionEvents: bus,
      resolveAgentAdapter,
      compileWorkflow: handle => compileWorkflow(handle, { tools: {}, candidates: [] }),
      appRegistry,
      persist: true,
      persistPath: join(tmp, "runs.json"),
      runsRoot: join(tmp, "runs"),
    })

    // Not registered yet (pre-feature install): the run is not re-bucketed.
    const before = await runner.startFromFile({ path })
    await runToEnd(runner, before.runId)
    expect(spawned[0]!).not.toHaveProperty("workspaceSlug", "app-test-yt")

    await registerAppWorkspace({ appId: "@test/yt", dir: appDir })
    const run = await runner.startFromFile({ path })
    await runToEnd(runner, run.runId)
    expect(spawned[1]).toMatchObject({ workspaceSlug: "app-test-yt", cwd: appDir })

    const explicit = await runner.startFromFile({ path, cwd: tmp })
    await runToEnd(runner, explicit.runId)
    expect(spawned[2]!).not.toHaveProperty("workspaceSlug", "app-test-yt")
  })

  it("spawns with zones: app dir read-only; run workspace + data dir writable; daemon workspace hidden", async () => {
    const { bus, registry, startSession, resolveAgentAdapter, spawned } = fixture({
      supportsFsZones: true,
      supportsHostContextIsolation: true,
    })
    const appDir = join(tmp, "apps", "yt")
    const dataDir = join(appDir, "data")
    const daemonWorkspace = join(tmp, "daemon-ws")
    mkdirSync(daemonWorkspace, { recursive: true })
    const path = writeApp(appDir, "transcribe")
    const appRegistry = createAppRegistry()
    appRegistry.upsertApp({
      appId: "@test/yt",
      dir: appDir,
      dataDir,
      agents: [],
      workflows: [{ id: "transcribe", path }],
      unvalidatedAgentTools: [],
    })
    const runner = createWorkflowRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter,
      compileWorkflow: handle => compileWorkflow(handle, { tools: {}, candidates: [] }),
      appRegistry,
      persist: true,
      persistPath: join(tmp, "runs.json"),
      runsRoot: join(tmp, "runs"),
      daemonWorkspace,
    })

    const run = await runner.startFromFile({ path })
    const final = await runToEnd(runner, run.runId)
    expect(final?.status).toBe("done")

    expect(run.workspace).toBeDefined()
    const args = startSession.mock.calls[0]![0] as {
      cwd: string
      fsZones?: { readOnly: string[]; writable: string[]; hidden: string[] }
      isolateHostContext?: boolean
    }
    expect(args.cwd).toBe(appDir)
    expect(args.isolateHostContext).toBe(true)
    if (resolveCommandSandbox() !== null) {
      expect(args.fsZones?.readOnly).toEqual([appDir])
      expect(args.fsZones?.writable).toEqual([dataDir, run.workspace])
      expect(args.fsZones?.hidden).toContain(daemonWorkspace)
    }
    // The run workspace exists before the agent starts (a bubblewrap bind source must).
    expect(existsSync(run.workspace!)).toBe(true)
    // The boundary the gateway will enforce on this session's daemon tools.
    const b = boundaryFromMeta(spawned[0]!.meta)
    expect(b?.appId).toBe("@test/yt")
    expect(b?.writable).toEqual([dataDir, run.workspace])
  })

  it("adds the operator's read grant for that app id only, read-only; no resolver = no grant", async () => {
    mkdirSync(join(tmp, "shared-facts"), { recursive: true })
    const grantDir = realpathSync(join(tmp, "shared-facts"))
    writeFileSync(join(grantDir, ".env"), "TOKEN=1")
    const grantedOf = async (appReadGrants: ((id: string) => readonly string[]) | undefined, appId: string) => {
      const { bus, registry, startSession, resolveAgentAdapter, spawned } = fixture({ supportsFsZones: true })
      const appDir = join(tmp, "apps", appId.replace("/", "_"))
      const path = writeApp(appDir, "transcribe")
      const appRegistry = createAppRegistry()
      appRegistry.upsertApp({
        appId,
        dir: appDir,
        dataDir: join(appDir, "data"),
        agents: [],
        workflows: [{ id: "transcribe", path }],
        unvalidatedAgentTools: [],
      })
      const runner = createWorkflowRunner({
        registry,
        sessionEvents: bus,
        resolveAgentAdapter,
        compileWorkflow: handle => compileWorkflow(handle, { tools: {}, candidates: [] }),
        appRegistry,
        persist: true,
        persistPath: join(tmp, `runs-${appId.replace("/", "_")}.json`),
        runsRoot: join(tmp, "runs"),
        ...(appReadGrants ? { appReadGrants } : {}),
      })
      const run = await runner.startFromFile({ path })
      await runToEnd(runner, run.runId)
      return { b: boundaryFromMeta(spawned[0]!.meta), startSession }
    }
    const resolver = (id: string) => (id === "@test/yt" ? [grantDir] : [])

    const withGrant = await grantedOf(resolver, "@test/yt")
    expect(withGrant.b?.readOnly).toContain(grantDir)
    expect(withGrant.b?.writable).not.toContain(grantDir)
    expect(withGrant.b?.readGrants).toEqual([grantDir])
    expect(withGrant.b?.unreadable).toEqual([join(grantDir, ".env")])

    const other = await grantedOf(resolver, "@test/other")
    expect(other.b?.readOnly).not.toContain(grantDir)
    expect(other.b?.readGrants).toBeUndefined()

    const none = await grantedOf(undefined, "@test/yt")
    expect(none.b?.readOnly).not.toContain(grantDir)
    expect(none.b?.unreadable).toBeUndefined()
  })

  it("a workflow no installed app owns gets no boundary", async () => {
    const { bus, registry, startSession, resolveAgentAdapter, spawned } = fixture({ supportsFsZones: true })
    const dir = join(tmp, "loose")
    const path = writeApp(dir, "loose-wf")
    const runner = createWorkflowRunner({
      registry,
      sessionEvents: bus,
      resolveAgentAdapter,
      compileWorkflow: handle => compileWorkflow(handle, { tools: {}, candidates: [] }),
      appRegistry: createAppRegistry(),
    })
    const run = await runner.startFromFile({ path, cwd: dir })
    await runToEnd(runner, run.runId)
    expect(startSession.mock.calls[0]![0]).not.toHaveProperty("fsZones")
    expect(boundaryFromMeta(spawned[0]!.meta)).toBeUndefined()
  })
})
