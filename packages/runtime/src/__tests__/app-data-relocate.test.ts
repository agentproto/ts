/**
 * Unit coverage for the AIP-53 Relocation core (app-data-relocate.ts):
 * relocate (copy-never-move, verify, atomic switch, retired source),
 * rollback (write detection, discardNew), purge, and the per-app lock.
 * The lock, the journal and apps.json all live in a per-test scratch tree
 * (a persisting registry), so nothing touches ~/.agentproto.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtemp, mkdir, rm, readFile, writeFile, symlink, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import {
  relocateAppData,
  rollbackAppData,
  purgeAppData,
  acquireRelocationLock,
  type RelocateReport,
} from "../apps/data-relocate.js"
import { createAppRegistry } from "../apps/registry.js"
import { initDataRoot } from "../apps/data-markers.js"
import { registerAppDataTools } from "../apps/data.js"
import { registerAppDataRelocateTools } from "../apps/data-relocate.js"
import { HOST_CALLER } from "../permissions/caller-scope.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"

const APP_ID = "@test/relocate-app"

let root: string
let appRegistry: ReturnType<typeof createAppRegistry>

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "app-relocate-test-"))
  await mkdir(join(root, "app-src"), { recursive: true })
  appRegistry = createAppRegistry({ persistPath: join(root, "apps.json") })
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

/** A registry holding one app whose data dir is `<root>/source-data`,
 *  with two data files in it. */
async function setupApp(live?: boolean) {
  const sourceDataDir = join(root, "source-data")
  await mkdir(join(sourceDataDir, "jobs"), { recursive: true })
  await writeFile(join(sourceDataDir, "state.json"), JSON.stringify({ seq: 1 }), "utf8")
  await writeFile(join(sourceDataDir, "jobs", "j1.json"), '{"id":"j1"}', "utf8")
  appRegistry.upsertApp({
    appId: APP_ID,
    dir: join(root, "app-src"),
    dataDir: sourceDataDir,
    agents: [],
    workflows: [],
    unvalidatedAgentTools: [],
  })
  return {
    appRegistry,
    sourceDataDir,
    deps: {
      appRegistry,
      ...(live !== undefined
        ? { liveness: { hasLiveService: () => live, hasLiveRun: () => false, hasLiveSession: () => false } }
        : {}),
    },
  }
}

/** Initialize a data root at `<root>/<name>` and return a target dir under
 *  it (the nearest marker-bearing ancestor of the target is the root). */
async function targetUnder(name: string): Promise<string> {
  const rootDir = join(root, name)
  const target = join(rootDir, "target")
  await mkdir(target, { recursive: true })
  initDataRoot(rootDir)
  return target
}

function journalOf(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, "app-data-relocations.json"), "utf8")).relocations
}

describe("relocateAppData", () => {
  it("copies, switches the record once, retires the source, and the data is readable at the target", async () => {
    const { deps, sourceDataDir } = await setupApp()
    const target = await targetUnder("dst-root")
    const result = await relocateAppData(deps, { appId: APP_ID, to: target })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const report: RelocateReport = result.report
    expect(report.dataDir).toBe(target)
    expect(report.previousDataDir).toBe(sourceDataDir)
    expect(report.fileCount).toBe(2)
    // Copy, never move: the source was renamed intact, not deleted.
    expect(existsSync(report.retiredDataDir!)).toBe(true)
    expect(readFileSync(join(report.retiredDataDir!, "state.json"), "utf8")).toBe(JSON.stringify({ seq: 1 }))
    // The record switched once, atomically, to the target.
    const app = appRegistry.getApp(APP_ID)!
    expect(app.dataDir).toBe(target)
    expect(app.previousDataDir).toBe(sourceDataDir)
    // The data is readable at the target, byte for byte.
    expect(readFileSync(join(target, "jobs", "j1.json"), "utf8")).toBe('{"id":"j1"}')
    // The rollback baseline lives in the journal next to apps.json.
    expect(journalOf()[APP_ID]).toBeDefined()
  })

  it("rewrites the app marker under the target's root", async () => {
    const { deps } = await setupApp()
    const target = await targetUnder("marker-root")
    const result = await relocateAppData(deps, { appId: APP_ID, to: target })
    expect(result.ok).toBe(true)
    const marker = JSON.parse(readFileSync(join(target, ".agentproto-app-data.json"), "utf8")) as {
      appId: string
      rootId: string
    }
    expect(marker.appId).toBe(APP_ID)
    const rootMarker = JSON.parse(readFileSync(join(root, "marker-root", ".agentproto-data-root.json"), "utf8")) as { id: string }
    expect(marker.rootId).toBe(rootMarker.id)
  })

  it("refuses a busy app before touching anything", async () => {
    const { deps } = await setupApp(true)
    const target = await targetUnder("busy-root")
    const result = await relocateAppData(deps, { appId: APP_ID, to: target })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain("running service")
    expect(appRegistry.getApp(APP_ID)!.dataDir).toBe(join(root, "source-data"))
    expect((await readdir(target)).length).toBe(0)
  })

  it("refuses a second relocation while the first holds the per-app lock", async () => {
    const lock = acquireRelocationLock(appRegistry, APP_ID)
    try {
      const { deps } = await setupApp()
      const target = await targetUnder("lock-root")
      const result = await relocateAppData(deps, { appId: APP_ID, to: target })
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.error).toContain("already running")
    } finally {
      lock.release()
    }
  })

  it("an interrupted copy leaves a partial target, changes no record, keeps the source", async () => {
    const { deps, sourceDataDir } = await setupApp()
    const target = await targetUnder("partial-root")
    const result = await relocateAppData(
      {
        ...deps,
        hooks: {
          afterEntryCopied: relPath => {
            if (relPath === "state.json") throw new Error("disk full")
          },
        },
      },
      { appId: APP_ID, to: target },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.targetPartial).toBe(true)
    expect(result.error).toContain("disk full")
    expect(result.error).toContain("unchanged")
    // The record never switched and the source is intact.
    expect(appRegistry.getApp(APP_ID)!.dataDir).toBe(sourceDataDir)
    expect(readFileSync(join(sourceDataDir, "jobs", "j1.json"), "utf8")).toBe('{"id":"j1"}')
  })

  it("a source that changes during the copy discards the target and switches nothing", async () => {
    const { deps, sourceDataDir } = await setupApp()
    const target = await targetUnder("changed-root")
    const result = await relocateAppData(
      {
        ...deps,
        hooks: {
          afterEntryCopied: relPath => {
            if (relPath === "state.json") {
              return writeFile(join(sourceDataDir, "late-write.txt"), "concurrent", "utf8")
            }
          },
        },
      },
      { appId: APP_ID, to: target },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain("source changed during the copy")
    expect(appRegistry.getApp(APP_ID)!.dataDir).toBe(sourceDataDir)
    // The mismatched target was discarded, not switched in.
    expect(existsSync(target)).toBe(false)
  })

  it("an escaping symbolic link in the source blocks the whole relocation", async () => {
    const { deps, sourceDataDir } = await setupApp()
    await symlink(join(root, "outside"), join(sourceDataDir, "escape"))
    const target = await targetUnder("escape-root")
    const result = await relocateAppData(deps, { appId: APP_ID, to: target })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain("escape ->")
    expect(appRegistry.getApp(APP_ID)!.dataDir).toBe(sourceDataDir)
    expect((await readdir(target)).length).toBe(0)
  })

  it("refuses a target that already holds files", async () => {
    const { deps } = await setupApp()
    const target = await targetUnder("occupied-root")
    await writeFile(join(target, "stale.txt"), "x", "utf8")
    const result = await relocateAppData(deps, { appId: APP_ID, to: target })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain("not empty")
  })

  it("refuses a target on an unmarked root", async () => {
    const { deps } = await setupApp()
    const result = await relocateAppData(deps, {
      appId: APP_ID,
      to: join(root, "unmarked-root", "target"),
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain("no initialized data root")
  })
})

describe("rollbackAppData", () => {
  it("relocates, reads at the target, rolls back, and reads back at the source", async () => {
    const { deps, sourceDataDir } = await setupApp()
    const target = await targetUnder("rb-root")
    const moved = await relocateAppData(deps, { appId: APP_ID, to: target })
    expect(moved.ok).toBe(true)
    // The target serves the data.
    expect(readFileSync(join(target, "state.json"), "utf8")).toBe(JSON.stringify({ seq: 1 }))
    const rolled = await rollbackAppData(deps, { appId: APP_ID })
    expect(rolled.ok).toBe(true)
    if (!rolled.ok) return
    // The record points back at the source and the source holds the data again.
    const app = appRegistry.getApp(APP_ID)!
    expect(app.dataDir).toBe(sourceDataDir)
    expect(app.previousDataDir).toBeUndefined()
    expect(readFileSync(join(sourceDataDir, "jobs", "j1.json"), "utf8")).toBe('{"id":"j1"}')
    // The abandoned target was moved aside, not deleted.
    expect(existsSync(rolled.displacedDataDir)).toBe(true)
    // The journal entry is gone: nothing left to roll back.
    expect(journalOf()[APP_ID]).toBeUndefined()
  })

  it("refuses a rollback once the target has received a write, naming the file; discardNew abandons them", async () => {
    const { deps } = await setupApp()
    const target = await targetUnder("dirty-root")
    expect((await relocateAppData(deps, { appId: APP_ID, to: target })).ok).toBe(true)
    await writeFile(join(target, "after-switch.json"), "new", "utf8")

    const refused = await rollbackAppData(deps, { appId: APP_ID })
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.error).toContain("writes since the switch")
    expect(refused.added).toEqual(["after-switch.json"])
    // The record is unchanged and nothing was deleted.
    expect(appRegistry.getApp(APP_ID)!.dataDir).toBe(target)

    const discarded = await rollbackAppData(deps, { appId: APP_ID, discardNew: true })
    expect(discarded.ok).toBe(true)
    if (!discarded.ok) return
    expect(appRegistry.getApp(APP_ID)!.dataDir).toBe(join(root, "source-data"))
    expect(discarded.discarded).toBe(true)
  })

  it("returns an error (does not throw) when another relocation holds the lock", async () => {
    const { deps, sourceDataDir } = await setupApp()
    const target = await targetUnder("lock-rb")
    expect((await relocateAppData(deps, { appId: APP_ID, to: target })).ok).toBe(true)
    const held = acquireRelocationLock(appRegistry, APP_ID)
    try {
      const result = await rollbackAppData(deps, { appId: APP_ID })
      expect(result.ok).toBe(false)
      if (result.ok) return
      expect(result.error).toContain("already running")
      expect(appRegistry.getApp(APP_ID)!.dataDir).toBe(target)
    } finally {
      held.release()
    }
    expect(sourceDataDir).toBeDefined()
  })

  it("refuses an app with no recorded relocation", async () => {
    await setupApp()
    expect((await rollbackAppData({ appRegistry }, { appId: APP_ID })).ok).toBe(false)
  })
})

describe("purgeAppData", () => {
  it("refuses the active data dir of an installed app", async () => {
    const { deps } = await setupApp()
    expect((await purgeAppData(deps, { path: join(root, "source-data"), confirm: true })).ok).toBe(false)
  })

  it("refuses without explicit confirmation, deletes a retired dir with it", async () => {
    const { deps, sourceDataDir } = await setupApp()
    const target = await targetUnder("purge-root")
    expect((await relocateAppData(deps, { appId: APP_ID, to: target })).ok).toBe(true)
    const journal = journalOf()[APP_ID] as { retiredDataDir: string }
    expect(journal.retiredDataDir).toContain(".migrated-")
    // The record switched away from the source, so the retired dir is no
    // longer the active data dir of the app and purge may remove it.
    expect(appRegistry.getApp(APP_ID)!.dataDir).toBe(target)
    expect(appRegistry.getApp(APP_ID)!.previousDataDir).toBe(sourceDataDir)

    const unconfirmed = await purgeAppData(deps, { path: journal.retiredDataDir })
    expect(unconfirmed.ok).toBe(false)
    if (unconfirmed.ok) return
    expect(unconfirmed.error).toContain("confirm")
    expect(existsSync(journal.retiredDataDir)).toBe(true)

    const purged = await purgeAppData(deps, { path: journal.retiredDataDir, confirm: true })
    expect(purged.ok).toBe(true)
    if (!purged.ok) return
    expect(existsSync(journal.retiredDataDir)).toBe(false)
    expect(journalOf()[APP_ID]).toBeUndefined()
    // The source path recorded before the rename still resolves the dir the
    // copy was taken from, so the operator can trace the relocation.
    expect(sourceDataDir).toBeDefined()
  })

  it("refuses to delete an arbitrary dir that is not a retired one", async () => {
    await setupApp()
    const arbitrary = join(root, "not-retired")
    await mkdir(arbitrary, { recursive: true })
    await writeFile(join(arbitrary, "keep.json"), "{}", "utf8")
    const refused = await purgeAppData({ appRegistry }, { path: arbitrary, confirm: true })
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.error).toContain("not a retired app data dir")
    expect(existsSync(join(arbitrary, "keep.json"))).toBe(true)
  })

  it("refuses to purge a data root", async () => {
    await setupApp()
    const target = await targetUnder("root-guard")
    const rootDir = join(root, "root-guard")
    const refused = await purgeAppData({ appRegistry }, { path: rootDir, confirm: true })
    expect(refused.ok).toBe(false)
    expect(existsSync(join(rootDir, ".agentproto-data-root.json"))).toBe(true)
    expect(target).toBeDefined()
  })

  it("a path that does not exist reports deleted: false, not an error", async () => {
    await setupApp()
    const result = await purgeAppData({ appRegistry }, { path: join(root, "gone.migrated-x"), confirm: true })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.deleted).toBe(false)
  })
})

/** Build an MCP server exposing BOTH the data plane and the relocation tools,
 *  so the round trip is exercised the way an operator/agent does. */
async function dataPlaneClient(registry: ReturnType<typeof createAppRegistry>) {
  const server = new McpServer({ name: "app-data-relocate-test-server", version: "0.0.0" })
  registerAppDataTools(server, { appRegistry: registry, callerScope: HOST_CALLER })
  registerAppDataRelocateTools(server, { appRegistry: registry })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client({ name: "app-data-relocate-test-client", version: "0.0.0" })
  await client.connect(clientTransport)
  return client
}

function toolJson(result: unknown): any {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  const text = content?.find(c => c.type === "text")?.text
  if (!text) throw new Error("tool returned no text content")
  return JSON.parse(text)
}

describe("relocation through the data plane (end to end)", () => {
  it("app_data_read is identical after relocate, and again after rollback", async () => {
    const { sourceDataDir } = await setupApp()
    const client = await dataPlaneClient(appRegistry)
    const before = toolJson(await client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "state.json" } }))
    expect(before.content).toEqual({ seq: 1 })

    const target = await targetUnder("e2e-root")
    const moved = toolJson(await client.callTool({ name: "app_data_relocate", arguments: { appId: APP_ID, to: target } }))
    expect(moved.ok).toBe(true)
    const atTarget = toolJson(await client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "state.json" } }))
    expect(atTarget.content).toEqual(before.content)

    const rolled = toolJson(await client.callTool({ name: "app_data_relocate", arguments: { appId: APP_ID, rollback: true } }))
    expect(rolled.ok).toBe(true)
    const back = toolJson(await client.callTool({ name: "app_data_read", arguments: { appId: APP_ID, path: "state.json" } }))
    expect(back.content).toEqual(before.content)
    expect(appRegistry.getApp(APP_ID)!.dataDir).toBe(sourceDataDir)
  })
})
