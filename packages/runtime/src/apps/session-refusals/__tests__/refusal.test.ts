/** The cases a gateway test does not reach: a session still starting, the maintenance app, and a job written before the refusal existed. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createCronScheduler } from "../../../automation/cron-scheduler.js"
import { createSessionEventBus } from "../../../sessions/event-bus.js"
import { stageSpawningCaller } from "../../../spawn/caller-context.js"
import { boundaryMeta, buildAppBoundary } from "../../boundary.js"
import { appCronRefusal } from "../cron.js"
import { installAppSessionSource } from "../lookup.js"
import { appSessionRefusal } from "../refusal.js"

let base = "", appDir = "", dataDir = ""
const rows = new Map<string, { meta?: Record<string, string> }>()
const meta = (appId: string, dir: string) => boundaryMeta(buildAppBoundary({ app: { appId, dir, dataDir } }))

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "app-refusal-")))
  appDir = join(base, "app"); dataDir = join(base, "data")
  mkdirSync(appDir); mkdirSync(dataDir)
  rows.clear()
  rows.set("sess_app", { meta: meta("@acme/app", appDir) })
  rows.set("sess_other_app", { meta: meta("@acme/other", appDir) })
  rows.set("sess_plain", {})
  installAppSessionSource({ sessions: rows, declaringApp: p => (p.startsWith(appDir) ? "@acme/app" : undefined), maintenanceAppDir: () => join(base, "maintenance") })
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe("appSessionRefusal", () => {
  it("judges only a session of an app, and one still starting too", () => {
    expect(appSessionRefusal("sess_app", "config_set", {})).toMatch(/not available/)
    expect(appSessionRefusal("sess_plain", "config_set", {})).toBeUndefined()
    expect(appSessionRefusal(undefined, "config_set", {})).toBeUndefined()
    const done = stageSpawningCaller("sess_starting", { meta: meta("@acme/app", appDir) })
    expect(appSessionRefusal("sess_starting", "config_set", {})).toMatch(/not available/)
    done()
  })

  it.each(["create_driver", "load_driver", "list_driver", "update_driver", "resolve_driver", "delete_driver"])("refuses %s", tool => {
    expect(appSessionRefusal("sess_app", tool, {})).toMatch(/not available/)
    expect(appSessionRefusal("sess_plain", tool, {})).toBeUndefined()
  })

  it("leaves maintain_run to the maintenance app shipped with the daemon, not to an app that takes its id", () => {
    mkdirSync(join(base, "maintenance"))
    rows.set("sess_maint", { meta: meta("@acme/maintenance", join(base, "maintenance")) })
    rows.set("sess_same_id", { meta: meta("@acme/maintenance", appDir) })
    expect(appSessionRefusal("sess_maint", "maintain_run", {})).toBeUndefined()
    expect(appSessionRefusal("sess_same_id", "maintain_run", {})).toMatch(/not available/)
  })

  it("refuses a declared workflow path that leads to a file the session can write", () => {
    const written = join(dataDir, "WORKFLOW.md"); writeFileSync(written, "x")
    const plain = join(appDir, "WORKFLOW.md"); writeFileSync(plain, "x")
    const link = join(appDir, "linked.md"); symlinkSync(written, link)
    expect(appSessionRefusal("sess_app", "workflow_run_file", { path: plain })).toBeUndefined()
    expect(appSessionRefusal("sess_app", "workflow_run_file", { path: link })).toMatch(/declares in its manifest/)
  })
})

describe("the cron jobs of an app's session", () => {
  const app = { kind: "session", sessionId: "sess_app" }
  it("prompts only a session of its app, named by id", () => {
    expect(appCronRefusal(app, { kind: "prompt-session", sessionId: "sess_app" })).toBeUndefined()
    for (const target of [{ sessionId: "sess_other_app" }, { sessionId: "sess_plain" }, { agent: "some-label" }]) {
      expect(appCronRefusal(app, { kind: "prompt-session", ...target })).toMatch(/can only prompt/)
    }
    expect(appCronRefusal({ kind: "operator" }, { kind: "command" })).toBeUndefined()
  })

  it("a command job written before is refused when it fires", async () => {
    const workspace = join(base, "ws"); mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["node"] }))
    const scheduler = createCronScheduler({ sessionEvents: createSessionEventBus(), registry: { get: (id: string) => rows.get(id), recordCommand: () => {} } as never, workspace, persist: false } as never)
    try {
      const action = { kind: "command", command: "node", args: ["-e", "0"] } as const
      const job = await scheduler.create({ schedule: "0 0 1 1 *", action: { ...action, args: [...action.args] }, createdBy: { kind: "session", sessionId: "sess_plain", proof: "proven" } })
      expect((await scheduler.run(job.id)).result?.ok).toBe(true)
      rows.set("sess_plain", { meta: meta("@acme/app", appDir) })
      const { result } = await scheduler.run(job.id)
      expect(result?.ok).toBe(false)
      expect(result?.summary).toMatch(/cannot run a command/)
    } finally { scheduler.shutdown() }
  })
})
