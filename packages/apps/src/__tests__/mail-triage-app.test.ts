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
    expect(app.version).toBe("0.3.0")
    const data = app.data as { seed?: string; dictionary?: string } | undefined
    expect(data?.seed).toBe(".agentproto/seed")
    expect(data?.dictionary).toBe(".agentproto/DATA.md")
    expect(app.agents.map(a => a.agent.id)).toEqual(["@agentproto/triager"])
  })

  it("bundles mailtriage.rules.get with a cli driver that passes the data dir", async () => {
    const { tools, drivers } = await loadAppBundledTools(APP_DIR)
    expect(tools.map(t => t.id)).toEqual(["mailtriage.rules.get"])
    expect(tools[0]!.approval).toBe("auto")
    expect(drivers.map(d => d.kind)).toEqual(["cli"])
  })

  it("lets the triager call the rules tool by the MCP name the app exposes", async () => {
    const app = await loadAppHandle(APP_DIR)
    const exposes = (app as unknown as { exposes?: { prefix: string; tools: Array<{ id: string; mcpName?: string }> } }).exposes!
    const entry = exposes.tools.find(t => t.id === "mailtriage.rules.get")!
    const name = exposedToolName(exposes.prefix, entry)
    expect(name).toBe("mailtriage_rules_get")
    expect(app.agents[0]!.agent.tools).toEqual([name])
  })
})
