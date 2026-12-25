/**
 * Registering the app tools re-syncs, in the background, every local install
 * whose APP.md changed since its record, and tells the host when it did.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { createAppRegistry } from "../registry.js"
import { initDataRoot } from "../data-markers.js"
import { createSessionsRegistry } from "../../sessions/sessions.js"
import { performInstall, registerAppTools } from "../tools.js"

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "local-resync-boot-"))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function emitApp(dir: string, workflowId: string): Promise<void> {
  await defineApp({
    id: "@t/boot",
    name: "boot",
    agents: [
      {
        agent: defineAgent({ schema: "agent/v1", id: "worker", description: "A worker.", model: "claude-sonnet-5", workflows: [{ ref: workflowId }] }),
        body: "Work.",
      },
    ],
    workflows: [
      defineWorkflow({
        id: workflowId,
        name: workflowId,
        description: "Does a thing.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [{ id: "s", kind: "tool", tool: "known_tool" }],
      }),
    ],
  }).emit(dir)
}

describe("registerAppTools: startup re-sync of local installs", () => {
  it("re-installs a stale local app, calls onAppsChanged once, and leaves a second registration idle", async () => {
    initDataRoot(root)
    const dir = join(root, "app")
    await emitApp(dir, "first")
    const appRegistry = createAppRegistry({ persistPath: join(root, "apps.json") })
    const res = await performInstall(dir, appRegistry, async () => ["known_tool"], undefined, { skipDaemonChecks: true })
    expect(res.ok).toBe(true)
    await emitApp(dir, "second")
    const later = new Date(Date.now() + 60_000)
    await utimes(join(dir, ".agentproto", "APP.md"), later, later)

    const onAppsChanged = vi.fn()
    registerAppTools(new McpServer({ name: "t", version: "0.0.0" }), {
      registry: createSessionsRegistry({ persist: false }),
      listRegisteredToolIds: async () => ["known_tool"],
      appRegistry,
      appsDir: join(root, "apps"),
      workspacesConfigPath: join(root, "workspaces.json"),
      onAppsChanged,
    } as Parameters<typeof registerAppTools>[1])

    await vi.waitFor(() => expect(appRegistry.getApp("@t/boot")!.workflows.map(w => w.id)).toEqual(["second"]))
    await vi.waitFor(() => expect(onAppsChanged).toHaveBeenCalledTimes(1))
    // The pass already ran for this registry: a second registration does nothing.
    registerAppTools(new McpServer({ name: "t", version: "0.0.0" }), {
      registry: createSessionsRegistry({ persist: false }),
      listRegisteredToolIds: async () => ["known_tool"],
      appRegistry,
      appsDir: join(root, "apps"),
      onAppsChanged,
    } as Parameters<typeof registerAppTools>[1])
    await new Promise(r => setTimeout(r, 50))
    expect(onAppsChanged).toHaveBeenCalledTimes(1)
  })
})
