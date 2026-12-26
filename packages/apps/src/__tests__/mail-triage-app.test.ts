/**
 * `mail-triage` is a folder-form app (`.agentproto/APP.md` + data seed +
 * bundled tool). This loads the REAL on-disk files through `loadAppHandle`,
 * the loader `app_install` uses, so a frontmatter mistake fails here.
 */

import { describe, it, expect } from "vitest"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadAppHandle, loadAppBundledTools, exposedToolName } from "@agentproto/app"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "mail-triage")

describe("mail-triage app", () => {
  it("loads through loadAppHandle with its identity and data plane", async () => {
    const app = await loadAppHandle(APP_DIR)
    expect(app.id).toBe("@agentproto/mail-triage")
    expect(app.version).toBe("0.4.0")
    const data = app.data as { seed?: string; dictionary?: string } | undefined
    expect(data?.seed).toBe(".agentproto/seed")
    expect(data?.dictionary).toBe(".agentproto/DATA.md")
    expect(app.agents.map(a => a.agent.id)).toEqual(["@agentproto/assistant", "@agentproto/triager", "@agentproto/reply-writer"])
  })

  it("bundles the rules and run tools with cli drivers that pass the data dir", async () => {
    const { tools, drivers } = await loadAppBundledTools(APP_DIR)
    expect(tools.map(t => t.id).sort()).toEqual([
      "mailtriage.rules.get",
      "mailtriage.run.list",
      "mailtriage.run.open",
      "mailtriage.run.record",
      "mailtriage.run.undo.record",
      "mailtriage.settings.set",
    ])
    expect(tools.every(t => t.approval === "auto")).toBe(true)
    expect(drivers.map(d => d.kind)).toEqual(["cli", "cli", "cli"])
  })

  it("exposes every bundled tool under its MCP name", async () => {
    const app = await loadAppHandle(APP_DIR)
    const exposes = (app as unknown as { exposes?: { prefix: string; tools: Array<{ id: string; mcpName?: string }> } }).exposes!
    expect(exposes.tools.map(t => exposedToolName(exposes.prefix, t)).sort()).toEqual([
      "mailtriage_rules_get",
      "mailtriage_run_list",
      "mailtriage_run_open",
      "mailtriage_run_record",
      "mailtriage_run_undo_record",
      "mailtriage_settings_set",
    ])
  })

  it("lets the triager call the rules and pass-report tools by the MCP names the app exposes", async () => {
    const app = await loadAppHandle(APP_DIR)
    const exposes = (app as unknown as { exposes?: { prefix: string; tools: Array<{ id: string; mcpName?: string }> } }).exposes!
    const entry = exposes.tools.find(t => t.id === "mailtriage.rules.get")!
    const name = exposedToolName(exposes.prefix, entry)
    expect(name).toBe("mailtriage_rules_get")
    const nameOf = (id: string) => exposedToolName(exposes.prefix, exposes.tools.find(t => t.id === id)!)
    const tools = app.agents.find(a => a.agent.id === "@agentproto/triager")!.agent.tools
    expect(tools).toEqual([name, nameOf("mailtriage.run.open"), nameOf("mailtriage.run.record")])
    expect(tools).toEqual(["mailtriage_rules_get", "mailtriage_run_open", "mailtriage_run_record"])
  })
})
