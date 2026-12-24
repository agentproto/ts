/**
 * An `optional` tool step through the daemon's own wiring (`createWorkflowRunnerFor`): the registration check comes from
 * `listRegisteredToolIds` and the owning app's bundled tools, read as the step starts. Only absence is tolerated.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { defineTool } from "@agentproto/tool"
import { defineDriver, implementTool } from "@agentproto/driver"

const appTools = vi.hoisted(() => ({ entry: undefined as unknown }))
vi.mock("../apps/workflow-tools.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../apps/workflow-tools.js")>()),
  resolveAppToolsForWorkflow: async () => appTools.entry,
}))

import { createWorkflowRunnerFor } from "../workflows/subsystem.js"
import { createSessionEventBus } from "../sessions/event-bus.js"
import { createAppRegistry } from "../apps/registry.js"

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "optional-tool-runner-"))
  appTools.entry = undefined
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const workflowFile = (tool: string): string => {
  const path = join(dir, "WORKFLOW.md")
  writeFileSync(
    path,
    `---
name: Optional read
id: optional-read
description: Reads from a tool another app may provide.
version: 1.0.0
inputs: {}
outputs: {}
steps:
  - id: read
    kind: tool
    tool: ${tool}
    optional: true
---
`,
    "utf8",
  )
  return path
}

function setup(opts: { listed: () => Promise<string[]>; sessionRows?: Record<string, unknown> }) {
  const calls: string[] = []
  const runner = createWorkflowRunnerFor({
    sessions: { get: (id: string) => opts.sessionRows?.[id] } as never,
    sessionEvents: createSessionEventBus(),
    resolveAgentAdapter: async () => null,
    webhookNotifier: {} as never,
    persist: false,
    resolveSandboxProvider: (async () => undefined) as never,
    daemonMcpUrl: "http://127.0.0.1:0/mcp",
    workspace: dir,
    appReadGrants: (() => []) as never,
    dispatchTool: async (name: string) => {
      calls.push(name)
      return { content: [{ type: "text", text: JSON.stringify({ from: name }) }] }
    },
    getAppRegistry: () => createAppRegistry({ persistPath: join(dir, "apps.json") }),
    getApprovalsEngine: () => ({}) as never,
    resolveModelRoleId: async () => undefined,
    listRegisteredToolIds: opts.listed,
  })!
  return { runner, calls }
}

async function finish(runner: NonNullable<ReturnType<typeof setup>["runner"]>, runId: string) {
  let run = runner.status(runId, { full: true } as never)
  for (let i = 0; i < 200 && run && !["done", "failed", "cancelled"].includes(run.status); i++) {
    await new Promise(r => setTimeout(r, 10))
    run = runner.status(runId, { full: true } as never)
  }
  return run!
}

describe("optional tool step in the daemon", () => {
  it("a tool missing from the registered list reports unavailable and is not dispatched", async () => {
    const { runner, calls } = setup({ listed: async () => ["something_else"] })
    const run = await finish(runner, (await runner.startFromFile({ path: workflowFile("demo_read") })).runId)
    expect(run.status).toBe("done")
    expect(JSON.stringify(run)).toContain('"unavailable":true')
    expect(calls).toEqual([])
  })

  it("an inherited object property name is not mistaken for an app tool", async () => {
    const { runner, calls } = setup({ listed: async () => [] })
    const run = await finish(runner, (await runner.startFromFile({ path: workflowFile("constructor") })).runId)
    expect(JSON.stringify(run)).toContain('"unavailable":true')
    expect(calls).toEqual([])
  })

  it("a registered tool is dispatched", async () => {
    const { runner, calls } = setup({ listed: async () => ["demo_read"] })
    const run = await finish(runner, (await runner.startFromFile({ path: workflowFile("demo_read") })).runId)
    expect(run.status).toBe("done")
    expect(calls).toEqual(["demo_read"])
  })

  it("a tool the app itself provides runs without being in the registered list", async () => {
    const ownTool = defineTool({ id: "demo_own", description: "Own.", inputSchema: z.object({}), outputSchema: z.any() })
    let ran = 0
    appTools.entry = {
      tools: { demo_own: ownTool },
      candidates: [
        defineDriver({
          id: "own-driver", name: "Own", description: "Own.", kind: "builtin",
          implements: [{ tool: "demo_own", version: "0.1.0" }],
          implementations: [implementTool(ownTool, () => { ran++; return { own: true } })],
        }),
      ],
    }
    const { runner, calls } = setup({ listed: async () => [] })
    const run = await finish(runner, (await runner.startFromFile({ path: workflowFile("demo_own") })).runId)
    expect(run.status).toBe("done")
    expect(ran).toBe(1)
    expect(calls).toEqual([])
  })

  it("a refusal for the session that started the run fails the step", async () => {
    const row = { id: "sess_a", toolDenyGrants: [{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/demo_read" }] }] }
    const { runner, calls } = setup({ listed: async () => ["demo_read"], sessionRows: { sess_a: row } })
    const run = await finish(runner, (await runner.startFromFile({ path: workflowFile("demo_read"), callerSessionId: "sess_a" })).runId)
    expect(run.status).toBe("failed")
    expect(JSON.stringify(run)).toContain("refused")
    expect(calls).toEqual([])
  })

  it("a registered list that is not ready fails the step instead of reading as absence", async () => {
    const { runner, calls } = setup({ listed: async () => { throw new Error("tool registry not ready yet (daemon still booting)") } })
    const run = await finish(runner, (await runner.startFromFile({ path: workflowFile("demo_read") })).runId)
    expect(run.status).toBe("failed")
    expect(JSON.stringify(run)).toContain("not ready")
    expect(calls).toEqual([])
  })
})
