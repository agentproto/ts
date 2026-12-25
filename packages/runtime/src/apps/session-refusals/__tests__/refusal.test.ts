/** The cases a gateway test does not reach: a session still starting, the maintenance app, and a job written before the refusal existed. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createCronScheduler } from "../../../automation/cron-scheduler.js"
import { createSessionEventBus } from "../../../sessions/event-bus.js"
import { stageSpawningCaller } from "../../../spawn/caller-context.js"
import { boundaryFromMeta, boundaryMeta, boundaryToSandboxZones, buildAppBoundary } from "../../boundary.js"
import { createSessionsRegistry } from "../../../sessions/sessions.js"
import { appCronRefusal, appOfCreator } from "../cron.js"
import { inheritedBoundary, installAppSessionSource } from "../lookup.js"
import { appSessionRefusal } from "../refusal.js"
import { launcherRefusal } from "../../../tools/launcher-gate.js"
import type { RunLauncher } from "@agentproto/run"
import { launcherOf } from "../../../orchestration/run-launchers.js"
import { mergedLauncher } from "../../../sessions/launcher-grants.js"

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
  installAppSessionSource({ sessions: rows, declaringApp: p => (p.startsWith(appDir) ? "@acme/app" : undefined), isInstalled: () => true, appOfRun: id => (id === "run_own" ? "@acme/app" : id === "run_other" ? "@acme/other" : undefined), appOfAppRun: () => undefined, maintenanceAppDir: () => join(base, "maintenance") })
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

  it("knows the app of a session still starting: its own declared workflow runs, another file does not", () => {
    const own = join(appDir, "WORKFLOW.md"); writeFileSync(own, "x")
    const done = stageSpawningCaller("sess_starting", { meta: meta("@acme/app", appDir) })
    try {
      expect(appSessionRefusal("sess_starting", "workflow_run_file", { path: own })).toBeUndefined()
      expect(appSessionRefusal("sess_starting", "workflow_run_file", { path: join(base, "other.md") })).toMatch(/declares in its manifest/)
    } finally { done() }
  })

  it("still judges the steps of a run once the record of the session that started it is erased", async () => {
    const step = (tool: string, sessionId: string) => launcherRefusal({ tool, args: {}, launchers: [{ sessionId, proved: true }], sessions: { get: (id: string) => rows.get(id) } as never })
    expect(appSessionRefusal("sess_app", "workflow_run_file", { path: join(appDir, "WORKFLOW.md") })).toBeUndefined()
    expect(appSessionRefusal("sess_plain", "workflow_run_file", { path: join(appDir, "WORKFLOW.md") })).toBeUndefined()
    rows.clear()
    expect(await step("config_set", "sess_app")).toMatch(/not available to a session of an app/)
    expect(await step("config_set", "sess_plain")).toBeUndefined()
  })

  it("still judges them after the daemon restarted too, from what the run kept", async () => {
    const launchers = JSON.parse(JSON.stringify(["sess_late", "sess_plain"].map(id => {
      if (id === "sess_late") rows.set(id, { meta: meta("@acme/app", appDir) })
      return launcherOf({ get: (x: string) => rows.get(x) } as never, id)
    }))) as RunLauncher[]
    // Another daemon: other sessions, and nothing judged there yet.
    const fresh = new Map<string, { meta?: Record<string, string> }>()
    const step = (l: RunLauncher, tool: string, args = {}) => launcherRefusal({ tool, args, launchers: [l], sessions: { get: (id: string) => fresh.get(id) } as never })
    rows.clear()
    installAppSessionSource({ sessions: rows, declaringApp: () => undefined, isInstalled: () => true, appOfRun: () => undefined, appOfAppRun: () => undefined, maintenanceAppDir: () => undefined })
    expect(await step(launchers[0]!, "config_set")).toMatch(/not available to a session of an app/)
    expect(await step(mergedLauncher({ sessionId: "sess_late", proved: true }, launchers[0]!), "config_set")).toMatch(/not available to a session of an app/)
    expect(await step(launchers[0]!, "app_run", { appId: "@acme/other" })).toMatch(/can only run that app/)
    expect(await step(launchers[1]!, "config_set")).toBeUndefined()
  })

  it("publishes an artifact only where the session can write", () => {
    const publish = (to?: string, runId = "run_own") => appSessionRefusal("sess_app", "workflow_publish", { runId, artifactKey: "k", ...(to ? { to } : {}) })
    expect(publish()).toBeUndefined()
    expect(publish(join(dataDir, "out.txt"))).toBeUndefined()
    for (const to of [join(appDir, "out.txt"), join(base, "out.txt"), "../out.txt"]) expect(publish(to), to).toBeDefined()
    expect(publish(join(dataDir, "out.txt"), "run_other")).toMatch(/only reaches the workflow runs/)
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
  const by = (sessionId: string) => ({ kind: "session", sessionId, proof: "proven" }) as const
  const command = { kind: "command", command: "node", args: ["-e", "0"] } as never
  const schedule = "0 0 1 1 *"
  let workspace = "", persistPath = "", seen: unknown[] = []
  beforeEach(() => {
    seen = []
    workspace = join(base, "ws"); persistPath = join(base, "cron-jobs.json")
    mkdirSync(join(workspace, ".agentproto"), { recursive: true })
    writeFileSync(join(workspace, ".agentproto", "allowed-commands.json"), JSON.stringify({ version: 1, commands: ["node"] }))
  })
  /** A daemon's scheduler: a new one on the same file is the daemon restarted. */
  const scheduler = () => createCronScheduler({
    sessionEvents: createSessionEventBus(), workspace, persistPath,
    registry: { get: (id: string) => rows.get(id), recordCommand: () => {} } as never,
    dispatchTool: async (_tool: string, inputs: Record<string, unknown>) => { seen.push({ cwd: inputs.cwd, appId: inheritedBoundary()?.appId }); return { content: [{ type: "text", text: "{}" }] } },
  } as never)

  it("prompts only a session of its app, named by id", () => {
    const app = appOfCreator(by("sess_app"), rows)
    expect(appCronRefusal(app, { kind: "prompt-session", sessionId: "sess_app" })).toBeUndefined()
    for (const target of [{ sessionId: "sess_other_app" }, { sessionId: "sess_plain" }, { agent: "some-label" }]) {
      expect(appCronRefusal(app, { kind: "prompt-session", ...target })).toMatch(/can only prompt/)
    }
    expect(appCronRefusal(appOfCreator({ kind: "operator" }, rows), { kind: "command" })).toBeUndefined()
  })

  it("keep the app's boundary when the session's record is erased and the daemon restarts; a user's job keeps running", async () => {
    const first = scheduler()
    const agent = await first.create({ schedule, action: { kind: "agent", harness: "mock", prompt: "x" } as never, createdBy: by("sess_app") })
    const users = await first.create({ schedule, action: command, createdBy: by("sess_plain") })
    first.shutdown()
    rows.clear()
    const second = scheduler()
    try {
      await second.run(agent.id, { wait: false })
      expect(seen).toEqual([{ cwd: appDir, appId: "@acme/app" }])
      await expect(second.update(agent.id, { action: command })).rejects.toThrow(/cannot run a command/)
      expect((await second.run(users.id)).result?.ok).toBe(true)
    } finally { second.shutdown() }
  })

  it("a job made before the app was recorded: judged by its creator, refused when that creator is unknown", async () => {
    const old = (id: string, sessionId: string) => ({ id, schedule, recurring: true, action: command, createdAt: "2026-01-01T00:00:00Z", active: true, finished: false, createdBy: by(sessionId) })
    writeFileSync(persistPath, JSON.stringify([old("cron_app", "sess_app"), { ...old("cron_workflow", "sess_app"), action: { kind: "tool", tool: "workflow_run_file", inputs: { path: "/x" } } }, { ...old("cron_other_app", "sess_app"), action: { kind: "tool", tool: "app_run", inputs: { appId: "@acme/other" } } }, old("cron_user", "sess_plain"), old("cron_gone", "sess_gone"), { ...old("cron_operator", "x"), createdBy: { kind: "operator" } }]))
    const s = scheduler()
    try {
      expect((await s.run("cron_app")).result).toMatchObject({ ok: false, summary: expect.stringMatching(/cannot run a command/) })
      expect((await s.run("cron_workflow")).result).toMatchObject({ ok: false, summary: expect.stringMatching(/can only call/) })
      expect((await s.run("cron_other_app")).result).toMatchObject({ ok: false, summary: expect.stringMatching(/can only run that app/) })
      expect(seen).toEqual([])
      expect((await s.run("cron_gone")).result).toMatchObject({ ok: false, summary: expect.stringMatching(/create the job again/) })
      expect((await s.run("cron_user")).result?.ok).toBe(true)
      expect((await s.run("cron_operator")).result?.ok).toBe(true)
    } finally { s.shutdown() }
  })
})

describe("the record of a session", () => {
  it("is still found after an archive and a restart, and only an erase loses it", async () => {
    const open = () => createSessionsRegistry({ persist: true, persistPath: join(base, "sessions.json"), transcriptDir: join(base, "transcripts") } as never)
    const first = open()
    const { id } = first.spawnAgent({ workspaceSlug: "default", cwd: appDir, adapterSlug: "mock", meta: meta("@acme/app", appDir), agentSession: { sessionId: "a", async *send() { return }, async cancel() {}, async close() {} } } as never)
    first.kill(id)
    first.archiveSession(id)
    first.compactTerminalRows({ hotCap: 0, hotDays: 0 } as never)
    expect(boundaryFromMeta(first.get(id)?.meta)?.appId).toBe("@acme/app")
    await first.shutdown()
    const second = open()
    expect(boundaryFromMeta(second.get(id)?.meta)?.appId).toBe("@acme/app")
    expect(second.forgetSession(id)).toBe("forgotten")
    expect(second.get(id)).toBeUndefined()
    await second.shutdown()
  })
})

describe("the daemon's own directory outside the user's home", () => {
  afterEach(() => vi.unstubAllEnvs())
  let home = "", disk = "", other = ""
  const zones = (daemonHome = join(home, ".agentproto")) => { vi.stubEnv("AGENTPROTO_HOME", daemonHome); return boundaryToSandboxZones(boundaryFromMeta(meta("@acme/app", appDir))!) }
  beforeEach(() => {
    home = join(base, "home"); disk = join(base, "disk"); other = join(base, "other")
    for (const d of [home, disk, other]) mkdirSync(d)
    vi.stubEnv("HOME", home)
  })

  it("is hidden when ~/.agentproto is a link, and when it was given a place of its own", () => {
    symlinkSync(disk, join(home, ".agentproto"))
    expect(zones().hidden.filter(h => h === disk)).toEqual([disk])
    expect(zones(other).hidden.filter(h => h === other || h === disk).sort()).toEqual([disk, other].sort())
  })

  it("is hidden when only a directory in it is a link; a link in the home, or above it, hides nothing", () => {
    mkdirSync(join(home, ".agentproto")); mkdirSync(join(home, "elsewhere"))
    expect(zones().hidden).toEqual([])
    symlinkSync(join(home, "elsewhere"), join(home, ".agentproto", "logs"))
    symlinkSync(base, join(home, ".agentproto", "above"))
    symlinkSync(join(base, "missing"), join(home, ".agentproto", "missing"))
    expect(zones().hidden).toEqual([])
    symlinkSync(disk, join(home, ".agentproto", "sessions"))
    expect(zones()).toMatchObject({ hidden: [disk], readOnly: [appDir] })
  })

  it("re-opens the listed names only, and not one that leads to another place", () => {
    symlinkSync(disk, join(home, ".agentproto"))
    for (const d of ["npm/bin", "npm/etc", "shims", "command-guard", "sessions", "brand-new", "node/lib"]) mkdirSync(join(disk, d), { recursive: true })
    for (const f of ["command-guard/mode", "command-guard/journal.jsonl", "config.json"]) writeFileSync(join(disk, f), "")
    symlinkSync(join(disk, "sessions"), join(disk, "node", "lib", "node_modules"))
    expect(zones().readOnly).toEqual([appDir, ...["npm/bin", "shims", "command-guard/mode"].map(p => join(disk, p))])
  })

  it("re-opens a listed entry that is itself a link to another disk, unless it leads to other data of the daemon", () => {
    const own = join(home, ".agentproto"), shims = join(other, "shims"), guard = join(other, "guard")
    for (const d of [own, shims, guard]) mkdirSync(d, { recursive: true })
    for (const f of ["mode", "journal.jsonl"]) writeFileSync(join(guard, f), "")
    symlinkSync(shims, join(own, "shims")); symlinkSync(guard, join(own, "command-guard"))
    expect(zones().hidden.sort()).toEqual([guard, shims])
    expect(zones().readOnly).toEqual([appDir, shims, join(guard, "mode")])
    symlinkSync(shims, join(own, "sessions"))
    expect(zones().readOnly).toEqual([appDir, join(guard, "mode")])
    // The same when the whole directory is a link: an entry that leads to another one of it stays closed.
    rmSync(own, { recursive: true })
    symlinkSync(disk, own); mkdirSync(join(disk, "sessions")); symlinkSync(join(disk, "sessions"), join(disk, "shims"))
    expect(zones().readOnly).toEqual([appDir])
  })

  it("follows the links of the first level only, as its contract says", () => {
    mkdirSync(join(home, ".agentproto", "sessions"), { recursive: true })
    symlinkSync(disk, join(home, ".agentproto", "sessions", "deeper"))
    expect(zones().hidden).toEqual([])
  })
})
