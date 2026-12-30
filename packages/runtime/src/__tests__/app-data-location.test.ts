/**
 * The AIP-53 forbidden-locations control (app-data-location.ts): one refusal
 * test per rule — under the app's code dir, inside a main git checkout, inside
 * a linked worktree, inside a temporary directory, and through a symbolic
 * link that leads into one of them — plus the accepted case, the two refusal
 * surfaces (the `app_install` tool and the config-load audit), and the
 * contract that a pre-control install keeps running with its
 * `data-location-unsafe` alert instead of being broken.
 *
 * The temp rule is exercised against roots the test sets itself
 * (`setDataLocationTempRoots`): the package's vitest setup narrows the
 * control's temp roots to none, because every hermetic fixture (the fake
 * `$HOME` included) lives under `os.tmpdir()` — exactly what the platform
 * defaults refuse.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { defineApp } from "@agentproto/app"
import { defineAgent } from "@agentproto/agent"
import {
  auditAppDataLocations,
  checkDataLocation,
  setDataLocationTempRoots,
} from "../apps/data-location.js"
import { refuseProtectedPath } from "../access/protected-files.js"
import { resetAppDataPlan, setAppDataPlan } from "../apps/data-plan.js"
import { registerAppTools, resolveInstallDataDir } from "../apps/tools.js"
import { registerAppDataTools } from "../apps/data.js"
import { HOST_CALLER } from "../permissions/caller-scope.js"
import { createAppRegistry, type AppRegistry } from "../apps/registry.js"
import { createSessionsRegistry } from "../sessions/sessions.js"
import { createSessionEventBus } from "../sessions/event-bus.js"

function parseToolJson(result: unknown): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}
function isError(result: unknown): boolean {
  return (result as { isError?: boolean }).isError === true
}

/** A one-agent app, the same shape the app-tools suite installs. */
async function emitSoloApp(id: string, dir: string): Promise<void> {
  const app = defineApp({
    id,
    name: "Location App",
    agents: [
      {
        agent: defineAgent({
          schema: "agent/v1",
          id: "worker",
          description: "A worker agent.",
          model: "claude-sonnet-5",
        }),
        body: "You do the thing.",
      },
    ],
  })
  await app.emit(dir)
}

/** The real-McpServer + InMemoryTransport harness the app verbs are tested
 *  through, trimmed to what an install and a data write need. */
async function setup(opts: { appRegistry?: AppRegistry } = {}) {
  const registry = createSessionsRegistry({
    sessionEvents: createSessionEventBus(),
    persist: false,
  })
  const appRegistry = opts.appRegistry ?? createAppRegistry()
  const server = new McpServer({ name: "app-data-location-test", version: "0.0.0" })
  registerAppTools(server, {
    registry,
    listRegisteredToolIds: async () => ["known_tool"],
    appRegistry,
    resolveAgentAdapter: async (slug: string) =>
      slug === "claude-code" || slug === "mastra-agent"
        ? {
            startSession: async () => ({
              sessionId: "adapter_app_data_location_test",
              send: async function* () {},
              cancel: async () => {},
              close: async () => {},
            }),
            commandPreview: "mock-adapter",
            agentManifestOption: "agent",
          }
        : null,
    // Never read the developer's real config, never hit the network.
    loadCatalogConfig: async () => ({ catalog: { defaultSource: false } }),
  })
  // The data plane, so the audit test can prove a flagged install keeps
  // being served (the location control never blocks it).
  registerAppDataTools(server, { appRegistry, callerScope: HOST_CALLER })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "app-data-location-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return { client, appRegistry }
}

describe("forbidden locations (AIP-53)", () => {
  beforeEach(() => {
    resetAppDataPlan()
    setDataLocationTempRoots([])
  })
  afterEach(() => {
    resetAppDataPlan()
    setDataLocationTempRoots([])
  })

  describe("resolveInstallDataDir — one refusal per rule, plus the accepted case", () => {
    it("refuses a data dir under the app's code dir", async () => {
      const codeDir = await mkdtemp(join(tmpdir(), "agp-loc-code-"))
      const res = await resolveInstallDataDir({
        appId: "@t/app",
        dir: codeDir,
        explicit: join(codeDir, "data"),
      })
      expect(res).toMatchObject({ ok: false })
      expect((res as { error: string }).error).toContain("forbidden location")
      expect((res as { error: string }).error).toContain("app's code dir")
    })

    it("refuses a data dir equal to the app's code dir", async () => {
      const codeDir = await mkdtemp(join(tmpdir(), "agp-loc-code-"))
      const res = await resolveInstallDataDir({ appId: "@t/app", dir: codeDir, explicit: codeDir })
      expect(res).toMatchObject({ ok: false })
      expect((res as { error: string }).error).toContain("app's code dir")
    })

    it("refuses a data dir inside a main git checkout (a .git directory at an ancestor)", async () => {
      const repo = await mkdtemp(join(tmpdir(), "agp-loc-repo-"))
      await mkdir(join(repo, ".git"))
      const res = await resolveInstallDataDir({
        appId: "@t/app",
        dir: await mkdtemp(join(tmpdir(), "agp-loc-code-")),
        explicit: join(repo, "store"),
      })
      expect(res).toMatchObject({ ok: false })
      expect((res as { error: string }).error).toContain("git working tree")
    })

    it("refuses a data dir inside a linked git worktree (a .git file at an ancestor)", async () => {
      const worktree = await mkdtemp(join(tmpdir(), "agp-loc-worktree-"))
      await writeFile(join(worktree, ".git"), "gitdir: /elsewhere/main/.git\n", "utf8")
      const res = await resolveInstallDataDir({
        appId: "@t/app",
        dir: await mkdtemp(join(tmpdir(), "agp-loc-code-")),
        explicit: join(worktree, "store"),
      })
      expect(res).toMatchObject({ ok: false })
      expect((res as { error: string }).error).toContain("git working tree")
    })

    it("refuses a data dir inside a temporary directory (platform default roots)", async () => {
      setDataLocationTempRoots(undefined)
      const res = await resolveInstallDataDir({
        appId: "@t/app",
        dir: await mkdtemp(join(tmpdir(), "agp-loc-code-")),
        explicit: "/tmp/agp-refused-tmp-data",
      })
      expect(res).toMatchObject({ ok: false })
      expect((res as { error: string }).error).toContain("forbidden location")
      expect((res as { error: string }).error).toContain("temporary directory")
    })

    it("resolves symbolic links before refusing: a link into a temp tree is caught", async () => {
      const base = await mkdtemp(join(tmpdir(), "agp-loc-link-"))
      const tempRoot = join(base, "scratch-tmp")
      await mkdir(tempRoot)
      await mkdir(join(tempRoot, "data"))
      setDataLocationTempRoots([tempRoot])
      const link = join(base, "looks-durable")
      await symlink(join(tempRoot, "data"), link)
      const res = await resolveInstallDataDir({
        appId: "@t/app",
        dir: await mkdtemp(join(tmpdir(), "agp-loc-code-")),
        explicit: link,
      })
      expect(res).toMatchObject({ ok: false })
      expect((res as { error: string }).error).toContain("temporary directory")
    })

    it("resolves symbolic links before refusing: a link into a git worktree is caught", async () => {
      const base = await mkdtemp(join(tmpdir(), "agp-loc-link-"))
      const repo = join(base, "repo")
      await mkdir(join(repo, ".git"), { recursive: true })
      await mkdir(join(repo, "store"))
      const link = join(base, "looks-durable")
      await symlink(join(repo, "store"), link)
      const res = await resolveInstallDataDir({
        appId: "@t/app",
        dir: await mkdtemp(join(tmpdir(), "agp-loc-code-")),
        explicit: link,
      })
      expect(res).toMatchObject({ ok: false })
      expect((res as { error: string }).error).toContain("git working tree")
    })

    it("accepts a durable location: a plain directory outside code, git and temp", async () => {
      const base = await mkdtemp(join(tmpdir(), "agp-loc-ok-"))
      const codeDir = join(base, "code")
      await mkdir(codeDir)
      const res = await resolveInstallDataDir({
        appId: "@t/app",
        dir: codeDir,
        explicit: join(base, "durable-store"),
      })
      expect(res).toEqual({ ok: true, dataDir: join(base, "durable-store") })
    })

    it("applies the same control to the configured data root and to apps.dataDirs.<id>", async () => {
      const repo = await mkdtemp(join(tmpdir(), "agp-loc-repo-"))
      await mkdir(join(repo, ".git"))
      const codeDir = await mkdtemp(join(tmpdir(), "agp-loc-code-"))
      // Level 4: the configured global root is in a git working tree.
      setAppDataPlan({ dataRoot: repo })
      const byRoot = await resolveInstallDataDir({ appId: "@t/app", dir: codeDir })
      expect(byRoot).toMatchObject({ ok: false })
      expect((byRoot as { error: string }).error).toContain("git working tree")
      // Level 2: the per-app override is in a git working tree.
      setAppDataPlan({ dataDirs: { "@t/app": join(repo, "store") } })
      const byEntry = await resolveInstallDataDir({ appId: "@t/app", dir: codeDir })
      expect(byEntry).toMatchObject({ ok: false })
      expect((byEntry as { error: string }).error).toContain("git working tree")
    })
  })

  describe("checkDataLocation", () => {
    it("reports the violated rule alongside the message", async () => {
      const codeDir = await mkdtemp(join(tmpdir(), "agp-loc-code-"))
      const res = await checkDataLocation(join(codeDir, "data"), { appDir: codeDir })
      expect(res).toMatchObject({ ok: false, rule: "app-code-dir" })
    })
  })

  describe("app_install — the refusal surfaces", () => {
    it("app_install {dataDir: \"/tmp/x\"} fails with the violated rule named", async () => {
      setDataLocationTempRoots(undefined)
      const dir = await mkdtemp(join(tmpdir(), "agp-loc-install-"))
      await emitSoloApp("@t/refused", dir)
      const { client } = await setup()
      const res = await client.callTool({
        name: "app_install",
        arguments: { dir, dataDir: "/tmp/agp-app-install-refused" },
      })
      expect(isError(res)).toBe(true)
      const error = parseToolJson(res).error
      expect(error).toContain("forbidden location")
      expect(error).toContain("temporary directory")
    })
  })

  describe("auditAppDataLocations — the config-load half", () => {
    it("flags an existing install in a forbidden location, and the app keeps running", async () => {
      const base = await mkdtemp(join(tmpdir(), "agp-loc-audit-"))
      const codeDir = join(base, "code")
      await mkdir(codeDir)
      const registry = createAppRegistry()
      registry.upsertApp({
        appId: "@t/legacy",
        dir: codeDir,
        // A pre-control install: its data sits under its own code dir.
        dataDir: join(codeDir, "data"),
        agents: [],
        workflows: [],
        unvalidatedAgentTools: [],
      })
      const issues = await auditAppDataLocations(registry)
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({ kind: "data-location-unsafe", appId: "@t/legacy" })
      expect(issues[0]!.problems[0]).toContain("app's code dir")
      // Reported through listIssues, like every registry issue.
      expect(registry.listIssues()).toHaveLength(1)
      expect(registry.listIssues()[0]).toMatchObject({ kind: "data-location-unsafe" })
      // The app keeps running: its record is untouched, and re-running the
      // audit replaces the set instead of stacking duplicates.
      await auditAppDataLocations(registry)
      expect(registry.listIssues()).toHaveLength(1)
      expect(registry.getApp("@t/legacy")!.dataDir).toBe(join(codeDir, "data"))
    })

    it("surfaces the alert in app_list and still serves the app's data plane", async () => {
      const dir = await mkdtemp(join(tmpdir(), "agp-loc-list-"))
      await emitSoloApp("@t/flagged", dir)
      const { client, appRegistry } = await setup()
      const installed = parseToolJson(
        await client.callTool({ name: "app_install", arguments: { dir } }),
      )
      expect(isError(installed)).toBe(false)
      // Simulate the pre-control placement: the recorded data dir moves under
      // the code dir (as an install made before the control would have it).
      const record = appRegistry.getApp("@t/flagged")!
      appRegistry.upsertApp({ ...record, dataDir: join(dir, "data") })
      await auditAppDataLocations(appRegistry)

      const listed = parseToolJson(await client.callTool({ name: "app_list", arguments: {} }))
      const entry = listed.find((a: { appId: string }) => a.appId === "@t/flagged")
      expect(entry.registryProblems.join(" ")).toContain("forbidden location")
      expect(entry.registryProblems.join(" ")).toContain("app's code dir")
      // Not blocked: the data plane keeps serving the flagged install.
      const write = await client.callTool({
        name: "app_data_write",
        arguments: { appId: "@t/flagged", path: "state.json", content: { step: 1 } },
      })
      expect(isError(write)).toBe(false)
    })

    it("re-checks every apps.dataDirs entry at config load: a forbidden one is flagged", async () => {
      const repo = await mkdtemp(join(tmpdir(), "agp-loc-repo-"))
      await mkdir(join(repo, ".git"))
      setAppDataPlan({ dataDirs: { "@t/remote-app": join(repo, "store") } })
      const registry = createAppRegistry()
      const issues = await auditAppDataLocations(registry)
      const entry = issues.find(i => i.appId === "@t/remote-app")
      expect(entry).toMatchObject({
        kind: "data-location-unsafe",
        appId: "@t/remote-app",
        dir: join(repo, "store"),
      })
      expect(entry!.problems[0]).toContain("git working tree")
    })

    it("re-checks the configured roots at config load: a data root under /tmp is flagged", async () => {
      setDataLocationTempRoots(undefined)
      setAppDataPlan({ dataRoot: "/tmp/agp-bad-data-root" })
      const registry = createAppRegistry()
      const issues = await auditAppDataLocations(registry)
      expect(issues).toHaveLength(1)
      expect(issues[0]).toMatchObject({
        kind: "data-location-unsafe",
        appId: null,
        dir: "/tmp/agp-bad-data-root",
      })
      expect(issues[0]!.problems[0]).toContain("temporary directory")
    })

    it("reports the offending path when only the state dir is unsafe", async () => {
      const base = await mkdtemp(join(tmpdir(), "agp-loc-state-"))
      const codeDir = join(base, "code")
      await mkdir(codeDir)
      // A state root inside a git working tree, a clean data dir beside it.
      const repo = await mkdtemp(join(tmpdir(), "agp-loc-repo-"))
      await mkdir(join(repo, ".git"))
      const registry = createAppRegistry({ stateRoot: repo })
      registry.upsertApp({
        appId: "@t/state-only",
        dir: codeDir,
        dataDir: join(base, "durable"),
        agents: [],
        workflows: [],
        unvalidatedAgentTools: [],
      })
      const issues = await auditAppDataLocations(registry)
      const issue = issues.find(i => i.appId === "@t/state-only")
      expect(issue).toMatchObject({ kind: "data-location-unsafe", appId: "@t/state-only" })
      // The OFFENDING path — the state dir, not the clean data dir.
      expect(issue!.dir).toBe(registry.getApp("@t/state-only")!.stateDir)
      expect(issue!.problems[0]).toContain("state dir")
      expect(issue!.problems[0]).toContain("git working tree")
    })

    it("a clean plan audits to no issues, and a reinstall clears a per-app alert", async () => {
      const base = await mkdtemp(join(tmpdir(), "agp-loc-clean-"))
      const codeDir = join(base, "code")
      await mkdir(codeDir)
      const registry = createAppRegistry()
      registry.upsertApp({
        appId: "@t/moving",
        dir: codeDir,
        dataDir: join(codeDir, "data"),
        agents: [],
        workflows: [],
        unvalidatedAgentTools: [],
      })
      await auditAppDataLocations(registry)
      expect(
        registry.listIssues().some(i => i.kind === "data-location-unsafe" && i.appId === "@t/moving"),
      ).toBe(true)
      // The operator moves the app out (a relocation writes the record);
      // the next audit clears the alert.
      const record = registry.getApp("@t/moving")!
      registry.upsertApp({ ...record, dataDir: join(base, "durable") })
      await auditAppDataLocations(registry)
      expect(registry.listIssues()).toEqual([])
    })
  })
})

describe("a data dir in an agentproto home", () => {
  let before: string | undefined
  let home: string
  beforeEach(async () => {
    before = process.env["AGENTPROTO_HOME"]
    setDataLocationTempRoots([])
    home = await mkdtemp(join(tmpdir(), "location-home-"))
    process.env["AGENTPROTO_HOME"] = home
  })
  afterEach(async () => {
    if (before === undefined) delete process.env["AGENTPROTO_HOME"]
    else process.env["AGENTPROTO_HOME"] = before
    setDataLocationTempRoots(undefined)
    await rm(home, { recursive: true, force: true })
  })

  it.each(["runs", "runs/r/data", "app-state", "app-state/a"])("is never at %s, though a state dir may be", async path => {
    expect(await checkDataLocation(join(home, path))).toMatchObject({ ok: false, rule: "access-records" })
    expect(await checkDataLocation(join(home, path), { state: true })).toEqual({ ok: true })
  })

  /** What the boot audit says of the default data root, `<home>/app-data`. */
  const audited = async (): Promise<number> => (await auditAppDataLocations(createAppRegistry())).length

  it.each(["app-state", "runs", "keys"])("reports a default data root linked into %s", async name => {
    await mkdir(join(home, name))
    await symlink(join(home, name), join(home, "app-data"))
    expect(await audited()).toBe(1)
  })

  it("reports a default data root linked into the default home, when the daemon's home is another", async () => {
    const before = process.env["HOME"]
    const user = await mkdtemp(join(tmpdir(), "location-user-"))
    process.env["HOME"] = user
    try {
      await mkdir(join(user, ".agentproto", "keys"), { recursive: true })
      await symlink(join(user, ".agentproto", "keys"), join(home, "app-data"))
      expect(await audited()).toBe(1)
    } finally {
      if (before === undefined) delete process.env["HOME"]
      else process.env["HOME"] = before
      await rm(user, { recursive: true, force: true })
    }
  })

  it.each([
    ["nested in the default home's keys", 1],
    ["linked to the default home's keys", 1],
    // The innermost home wins: its `app-data` is written by the tools, so there is nothing to report.
    ["nested in the default home's app-state", 0],
  ])(
    "judges the default data root of a home %s as the tools do",
    async (where, issues) => {
      const before = process.env["HOME"]
      const user = await mkdtemp(join(tmpdir(), "location-user-"))
      process.env["HOME"] = user
      try {
        const at = join(user, ".agentproto", where.endsWith("keys") ? "keys" : "app-state", "daemon")
        await mkdir(at, { recursive: true })
        const own = where.startsWith("linked") ? join(home, "own") : at
        if (own !== at) await symlink(at, own)
        process.env["AGENTPROTO_HOME"] = own
        await mkdir(join(own, "app-data"))
        expect(await audited()).toBe(issues)
        const write = (): void => refuseProtectedPath(join(own, "app-data", "a", "file"))
        if (issues === 0) expect(write).not.toThrow()
        else expect(write).toThrow("no tool writes there")
      } finally {
        if (before === undefined) delete process.env["HOME"]
        else process.env["HOME"] = before
        await rm(user, { recursive: true, force: true })
      }
    },
  )

  it("does not let `derived` open anything but the default data root", async () => {
    const before = process.env["HOME"]
    const user = await mkdtemp(join(tmpdir(), "location-user-"))
    const outside = await mkdtemp(join(tmpdir(), "location-outside-"))
    process.env["HOME"] = user
    try {
      await mkdir(join(user, ".agentproto"))
      await symlink(outside, join(user, ".agentproto", "keys"))
      expect(() => refuseProtectedPath(outside, { derived: true })).toThrow("no tool writes there")
    } finally {
      if (before === undefined) delete process.env["HOME"]
      else process.env["HOME"] = before
      await rm(user, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  it.each(["the user's home", "the default home"])(
    "refuses a write below a data root nested in the default home's keys when %s is a link",
    async linked => {
      const before = process.env["HOME"]
      const root = await mkdtemp(join(tmpdir(), "location-linked-"))
      try {
        const user = join(root, "user")
        const data = linked === "the default home" ? join(root, "data") : join(user, ".agentproto")
        await mkdir(join(data, "keys", "daemon", "app-data"), { recursive: true })
        if (linked === "the default home") {
          await mkdir(user)
          await symlink(data, join(user, ".agentproto"))
          process.env["HOME"] = user
        } else {
          await symlink(user, join(root, "link"))
          process.env["HOME"] = join(root, "link")
        }
        const own = join(process.env["HOME"], ".agentproto", "keys", "daemon")
        process.env["AGENTPROTO_HOME"] = own
        for (const at of [own, join(data, "keys", "daemon")]) {
          expect(() => refuseProtectedPath(join(at, "app-data", "a", "file"))).toThrow("no tool writes there")
        }
      } finally {
        if (before === undefined) delete process.env["HOME"]
        else process.env["HOME"] = before
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("refuses a write where a closed entry of the default home leads into another home's app-data", async () => {
    const before = process.env["HOME"]
    const user = await mkdtemp(join(tmpdir(), "location-user-"))
    process.env["HOME"] = user
    try {
      await mkdir(join(home, "app-data", "s"), { recursive: true })
      await mkdir(join(user, ".agentproto"))
      await symlink(join(home, "app-data", "s"), join(user, ".agentproto", "sessions"))
      for (const at of [join(home, "app-data", "s"), join(user, ".agentproto", "sessions")]) {
        expect(() => refuseProtectedPath(join(at, "file"))).toThrow("no tool writes there")
      }
      expect(() => refuseProtectedPath(join(home, "app-data", "a", "file"))).not.toThrow()
    } finally {
      if (before === undefined) delete process.env["HOME"]
      else process.env["HOME"] = before
      await rm(user, { recursive: true, force: true })
    }
  })

  it("reports a default data root that holds where a closed entry of the home leads", async () => {
    await mkdir(join(home, "app-data", "s"), { recursive: true })
    await symlink(join(home, "app-data", "s"), join(home, "sessions"))
    expect(await audited()).toBe(1)
  })

  it("does not report a plain default data root, nor one linked outside the home", async () => {
    await mkdir(join(home, "app-data"))
    expect(await audited()).toBe(0)
    const outside = await mkdtemp(join(tmpdir(), "location-outside-"))
    try {
      await rm(join(home, "app-data"), { recursive: true })
      await symlink(outside, join(home, "app-data"))
      expect(await audited()).toBe(0)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it("does not report the usual state root and state dirs at boot", async () => {
    const appRegistry = createAppRegistry()
    const listApps = () => [{ appId: "a", dir: join(tmpdir(), "a-code"), stateDir: join(home, "app-state", "a") }]
    setAppDataPlan({ stateRoot: join(home, "app-state") })
    try {
      expect(await auditAppDataLocations({ ...appRegistry, listApps } as unknown as AppRegistry)).toEqual([])
    } finally {
      resetAppDataPlan()
    }
  })

  it("is not a folder that holds where a linked entry of the home leads", async () => {
    const outside = await mkdtemp(join(tmpdir(), "location-outside-"))
    try {
      await mkdir(join(outside, "sessions"))
      await symlink(join(outside, "sessions"), join(home, "sessions"))
      expect(await checkDataLocation(outside)).toMatchObject({ ok: false, rule: "access-records" })
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })

  it("is not there through a link either, and its usual place stays accepted", async () => {
    await mkdir(join(home, "runs"))
    await symlink(join(home, "runs"), join(home, "elsewhere"))
    expect((await checkDataLocation(join(home, "elsewhere", "d"))).ok).toBe(false)
    expect(await checkDataLocation(join(home, "app-data", "a"))).toEqual({ ok: true })
  })
})
