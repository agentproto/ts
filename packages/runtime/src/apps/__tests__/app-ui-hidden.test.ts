/**
 * `ui.hidden`: an app left out of the panel launcher without being
 * uninstalled. Covers the field's trip through install/resync, the launcher
 * (`makeInstalledAppUiApps`), and what a hidden app keeps: its place in the
 * installed list, its tools, its routines and its data dir.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import { defineWorkflow } from "@agentproto/workflow"
import { performAppToolCall, performInstall } from "../tools.js"
import { createAppRegistry, type AppRegistry } from "../registry.js"
import { appDataDir } from "../data.js"
import { createUiHtmlCache, makeInstalledAppUiApps } from "../ui-apps.js"

const resolvableAdapter = async () => ({
  startSession: async () => ({ sessionId: "x", send: async function* () {}, cancel: async () => {}, close: async () => {} }),
  commandPreview: "mock",
})

async function emitFixture(dir: string, appId: string, hidden: boolean | undefined): Promise<void> {
  await defineApp({
    id: appId,
    name: "Quiet desk",
    agents: [
      {
        agent: defineAgent({ schema: "agent/v1", id: "worker", description: "A worker.", model: "claude-sonnet-5", workflows: [{ ref: "do-thing" }] }),
        body: "Work.",
      },
    ],
    workflows: [
      defineWorkflow({
        id: "do-thing",
        name: "Do thing",
        description: "Does a thing.",
        version: "0.1.0",
        inputs: {},
        outputs: {},
        steps: [{ id: "s1", kind: "tool", tool: "known_tool" }],
      }),
    ],
    ui: { html: "<html>quiet</html>", tools: ["known_tool"], ...(hidden !== undefined ? { hidden } : {}) },
  }).emit(dir)
}

describe("ui.hidden", () => {
  let dir: string
  let appRegistry: AppRegistry

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "app-ui-hidden-"))
    appRegistry = createAppRegistry()
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("is kept on the installed record, and again when the same app is installed over itself (resync)", async () => {
    await emitFixture(dir, "@test/quiet-desk", true)
    const first = await performInstall(dir, appRegistry, async () => ["known_tool"], resolvableAdapter)
    expect(first.ok && first.record.ui?.hidden).toBe(true)
    const again = await performInstall(dir, appRegistry, async () => ["known_tool"], resolvableAdapter)
    expect(again.ok && again.record.ui?.hidden).toBe(true)
    expect(appRegistry.getApp("@test/quiet-desk")?.ui?.hidden).toBe(true)
  })

  it("absent: no hidden key on the record, and the app is in the launcher", async () => {
    await emitFixture(dir, "@test/loud-desk", undefined)
    const result = await performInstall(dir, appRegistry, async () => ["known_tool"], resolvableAdapter)
    expect(result.ok).toBe(true)
    expect("hidden" in (appRegistry.getApp("@test/loud-desk")?.ui ?? {})).toBe(false)
    const panels = makeInstalledAppUiApps(appRegistry, createUiHtmlCache(), new Set())
    expect(panels.map(p => p.id)).toEqual(["app_ui_loud_desk"])
  })

  it("a non-boolean value is refused at definition time", () => {
    expect(() =>
      defineApp({
        id: "@test/bad-desk",
        agents: [],
        workflows: [],
        ui: { html: "<html></html>", hidden: "yes" as never },
      }),
    ).toThrow(/ui\.hidden/)
  })

  describe("a hidden app next to a listed one", () => {
    const upsert = async (appId: string, hidden: boolean) => {
      const uiPath = join(dir, `${appId.split("/")[1]}.html`)
      await writeFile(uiPath, "<html></html>", "utf8")
      appRegistry.upsertApp({
        appId,
        dir,
        agents: [],
        workflows: [],
        routines: [{ id: "nightly", path: join(dir, "nightly", "ROUTINE.md") }],
        unvalidatedAgentTools: [],
        ui: { path: uiPath, tools: ["known_tool"], ...(hidden ? { hidden } : {}) },
      })
    }

    it("is not in the launcher", async () => {
      await upsert("@test/quiet-desk", true)
      await upsert("@test/loud-desk", false)
      const panels = makeInstalledAppUiApps(appRegistry, createUiHtmlCache(), new Set())
      expect(panels.map(p => p.id)).toEqual(["app_ui_loud_desk"])
    })

    it("stays in the installed apps", async () => {
      await upsert("@test/quiet-desk", true)
      expect(appRegistry.listApps().map(a => a.appId)).toEqual(["@test/quiet-desk"])
    })

    it("keeps its tools: a call to its allowlisted tool still dispatches", async () => {
      await upsert("@test/quiet-desk", true)
      const result = await performAppToolCall(
        appRegistry,
        { appId: "@test/quiet-desk", tool: "known_tool", args: { x: 1 } },
        { dispatchTool: async (name, args) => ({ name, args }) },
      )
      expect(JSON.stringify(result)).toContain("known_tool")
      expect(JSON.stringify(result)).not.toContain("not installed")
    })

    it("keeps its routines and its data dir", async () => {
      await upsert("@test/quiet-desk", true)
      const app = appRegistry.getApp("@test/quiet-desk")!
      expect(app.routines?.map(r => r.id)).toEqual(["nightly"])
      const visible = { ...app, ui: { ...app.ui!, hidden: undefined } }
      expect(appDataDir(app)).toBe(appDataDir(visible))
    })
  })
})
