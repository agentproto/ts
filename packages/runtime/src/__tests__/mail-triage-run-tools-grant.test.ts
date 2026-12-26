/**
 * Mail Triage's triager names two exposed write tools. A session started by `app_run` sees an exposed write tool
 * only when its own app grants it through `requires.apps[].tools`, so APP.md must grant every write tool an agent lists.
 * Uses the runtime's real policy functions on the app's real APP.md and AGENT.md files.
 */
import { describe, it, expect } from "vitest"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { exposedToolName, type AppExposedTool } from "@agentproto/app"
import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { createAppRegistry } from "../apps/registry.js"
import { APP_AGENT_META_KEY } from "../sessions/contract.js"
import { exposedToolGrantKey, exposedToolGrantsFor, exposedToolVisible, requiredToolGrants, unmetRequires } from "../tools/exposed-tools-policy.js"

const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "apps", "mail-triage")
const front = (path: string) => readFrontMatter(readFileSync(path, "utf8")).data as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const app = front(join(APP_DIR, ".agentproto/APP.md"))
const APP_ID = app.id as string
const OTHER = "@example/other-app"

function registry() {
  const reg = createAppRegistry()
  reg.upsertApp({
    appId: APP_ID,
    dir: APP_DIR,
    version: app.version,
    agents: [],
    workflows: [],
    unvalidatedAgentTools: [],
    exposes: app.exposes,
    requiresApps: app.requires?.apps,
  })
  reg.upsertApp({ appId: OTHER, dir: APP_DIR, agents: [], workflows: [], unvalidatedAgentTools: [] })
  return reg
}

const exposed = (app.exposes.tools as AppExposedTool[]).map(entry => ({ appId: APP_ID, entry, name: exposedToolName(app.exposes.prefix, entry) }))
const agentTools = (id: string) => (front(join(APP_DIR, ".agentproto/agents", id, "AGENT.md")).tools as unknown[]).filter((t): t is string => typeof t === "string")

describe("mail-triage grants its own exposed write tools to its agents", () => {
  it("grants every exposed write tool that one of its agents lists", () => {
    const grants = requiredToolGrants(registry(), registry().getApp(APP_ID))
    const writeNames = new Set(exposed.filter(t => t.entry.access !== "read").map(t => t.name))
    for (const id of readdirSync(join(APP_DIR, ".agentproto/agents"))) {
      for (const name of agentTools(id).filter(n => writeNames.has(n))) {
        expect(grants.has(exposedToolGrantKey(APP_ID, name)), `${id} lists ${name}`).toBe(true)
      }
    }
  })

  it("lets an app_run session of this app see the triager's two tools, and a session of no app not", () => {
    const reg = registry()
    const tool = (name: string) => exposed.find(t => t.name === name)!
    const fromApp = { grants: exposedToolGrantsFor(reg, { [APP_AGENT_META_KEY]: APP_ID }) }
    for (const name of ["mailtriage_run_open", "mailtriage_run_record"]) {
      expect(exposedToolVisible("read", tool(name), fromApp), name).toBe(true)
      expect(exposedToolVisible("read", tool(name), { grants: exposedToolGrantsFor(reg, {}) }), name).toBe(false)
      expect(exposedToolVisible("read", tool(name), { grants: exposedToolGrantsFor(reg, { [APP_AGENT_META_KEY]: OTHER }) }), name).toBe(false)
    }
    expect(exposedToolVisible("read", tool("mailtriage_rules_get"), undefined)).toBe(true)
  })

  it("the self entry is not an unmet requirement once the app is installed", () => {
    const reg = registry()
    expect(unmetRequires(reg, reg.getApp(APP_ID)?.requiresApps)).toEqual([])
  })

  it("does not grant the tools nobody asked for", () => {
    const grants = requiredToolGrants(registry(), registry().getApp(APP_ID))
    expect(grants.has(exposedToolGrantKey(APP_ID, "mailtriage_settings_set"))).toBe(false)
    expect(grants.has(exposedToolGrantKey(APP_ID, "mailtriage_run_undo_record"))).toBe(false)
  })
})
