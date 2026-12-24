/**
 * `ui.crossApp`: the field's trip through install and resync, and what it must
 * not touch. The call path itself is in `__tests__/app-cross-app-write-http.test.ts`.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { performInstall } from "../tools.js"
import { createAppRegistry, type AppRegistry } from "../registry.js"
import { installedUiRecord } from "../install/installed-ui.js"
import { decideCrossAppCall } from "../cross-app/decide.js"

const resolvableAdapter = async () => ({
  startSession: async () => ({ sessionId: "x", send: async function* () {}, cancel: async () => {}, close: async () => {} }),
  commandPreview: "mock",
})

const DECLARED = [{ app: "@test/back-ledger", tools: ["ledger_read", "ledger_post"] }]

describe("installedUiRecord", () => {
  it("carries ui.crossApp onto the installed record", () => {
    expect(installedUiRecord("ui.html", { crossApp: DECLARED } as never, false).crossApp).toEqual(DECLARED)
  })
  it("absent: no key", () => {
    expect("crossApp" in installedUiRecord("ui.html", {} as never, false)).toBe(false)
  })
})

describe("decideCrossAppCall with a renamed app declared under both ids", () => {
  it("merges the tool lists of entries naming the same app", () => {
    const registry = createAppRegistry()
    const entry = (appId: string, extra: object) => ({ appId, dir: "/x", agents: [], workflows: [], unvalidatedAgentTools: [], ...extra })
    registry.upsertApp(entry("@test/back-ledger", { exposes: { prefix: "ledger", agents: [], workflows: [], tools: [{ id: "ledger_read", mcpName: "r", access: "read", description: "Reads." }] } }) as never)
    registry.upsertApp(entry("@test/front-desk", { ui: { path: "/x/ui.html", crossApp: [{ app: "@test/back-ledger", tools: ["other"] }, { app: "@test/back-ledger", tools: ["ledger_read"] }] } }) as never)
    expect(decideCrossAppCall(registry, "@test/front-desk", "@test/back-ledger", "ledger_read")).toEqual({ ok: true, access: "read" })
  })
})

describe("ui.crossApp through install and resync", () => {
  let dir: string
  let appRegistry: AppRegistry
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-ui-cross-app-"))
    appRegistry = createAppRegistry()
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const emit = (crossApp: typeof DECLARED | undefined) =>
    defineApp({
      id: "@test/front-desk",
      name: "Front desk",
      agents: [
        {
          agent: defineAgent({ schema: "agent/v1", id: "worker", description: "A worker.", model: "claude-sonnet-5", workflows: [{ ref: "do-thing" }] }),
          body: "Work.",
        },
      ],
      workflows: [
        defineWorkflow({
          id: "do-thing", name: "Do thing", description: "Does a thing.", version: "0.1.0", inputs: {}, outputs: {},
          steps: [{ id: "s1", kind: "tool", tool: "known_tool" }],
        }),
      ],
      ui: { html: "<html>front</html>", tools: ["known_tool"], ...(crossApp ? { crossApp } : {}) },
    }).emit(dir)

  it("is kept at install and again when the same app is installed over itself", async () => {
    await emit(DECLARED)
    const first = await performInstall(dir, appRegistry, async () => ["known_tool"], resolvableAdapter)
    expect(first.ok && first.record.ui?.crossApp).toEqual(DECLARED)
    const again = await performInstall(dir, appRegistry, async () => ["known_tool"], resolvableAdapter)
    expect(again.ok && again.record.ui?.crossApp).toEqual(DECLARED)
    expect(appRegistry.getApp("@test/front-desk")?.ui?.crossApp).toEqual(DECLARED)
  })

  it("absent: no crossApp key, and nothing is declared", async () => {
    await emit(undefined)
    await performInstall(dir, appRegistry, async () => ["known_tool"], resolvableAdapter)
    expect("crossApp" in (appRegistry.getApp("@test/front-desk")?.ui ?? {})).toBe(false)
    expect(decideCrossAppCall(appRegistry, "@test/front-desk", "@test/back-ledger", "ledger_read")).toMatchObject({ ok: false, code: "not_declared" })
  })
})
