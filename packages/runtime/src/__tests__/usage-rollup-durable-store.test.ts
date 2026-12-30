/**
 * The rollup must see the sessions the registry no longer holds.
 *
 * `collectSessionSnapshots` unions the registry with the on-disk
 * `<sessions>/<id>/index.json` sidecars, so a session that spent money but is
 * gone from memory (another machine's, dropped by the boot-history cap, never
 * re-registered) still lands in the total — exactly once, and without re-reading
 * the whole store on every call.
 *
 * Real temp dirs and real sidecars; only the disk SCAN is counted, so the cache
 * claim is measured rather than asserted by inspection.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as indexStore from "../sessions/index-store.js"
import { COLD_TTL_MS, resetColdSessionCache } from "../sessions/cold-list.js"
import { collectSessionSnapshots } from "../accounts/usage-rollup-service.js"
import { readUsageSnapshots } from "../accounts/usage-snapshot-log.js"
import { sessionEventsPath } from "../transcripts/transcript-writer.js"
import type { SessionsRegistry } from "../sessions/types.js"

vi.mock("../sessions/index-store.js", async importOriginal => {
  const orig = await importOriginal<typeof import("../sessions/index-store.js")>()
  return { ...orig, readAllSessionIndexesAsync: vi.fn(orig.readAllSessionIndexesAsync) }
})

const scan = vi.mocked(indexStore.readAllSessionIndexesAsync)

/** A registry holding `rows`, reading snapshots off `baseDir`. */
function registryStub(rows: unknown[], baseDir: string): SessionsRegistry {
  return {
    list: () => rows,
    readUsageSnapshots: async (id: string) => readUsageSnapshots(id, baseDir),
    transcriptBaseDir: baseDir,
  } as unknown as SessionsRegistry
}

/** One cumulative `usage_snapshot` line, the shape the writer emits. */
function writeUsage(sessionId: string, baseDir: string, costUsd: number, ts: string): void {
  const path = sessionEventsPath(sessionId, baseDir)
  mkdirSync(join(baseDir, sessionId), { recursive: true })
  writeFileSync(
    path,
    JSON.stringify({
      seq: 1,
      ts,
      kind: "usage_snapshot",
      sessionId,
      costUsd,
      tokensIn: 100,
      tokensOut: 50,
      source: "computed",
    }) + "\n",
  )
}

function writeIndex(
  baseDir: string,
  entry: Partial<indexStore.SessionIndexEntry> & { id: string },
): void {
  indexStore.writeSessionIndex(
    {
      kind: "agent-cli",
      status: "exited",
      alive: false,
      startedAt: "2026-07-20T10:00:00.000Z",
      ...entry,
    } as indexStore.SessionIndexEntry,
    baseDir,
  )
}

describe("collectSessionSnapshots over the durable store", () => {
  let baseDir: string
  const NOW = Date.parse("2026-07-24T12:00:00.000Z")
  const IN_WINDOW = "2026-07-24T11:00:00.000Z"

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "usage-durable-"))
    resetColdSessionCache()
    scan.mockClear()
    vi.spyOn(Date, "now").mockReturnValue(NOW)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    resetColdSessionCache()
    rmSync(baseDir, { recursive: true, force: true })
  })

  it("counts a session the registry no longer holds", async () => {
    writeIndex(baseDir, {
      id: "sess_diskonly",
      origin: "ci:pr-review",
      restart: { harness: "codex", accessProfile: { profileRef: "durable-prof" } } as never,
    })
    writeUsage("sess_diskonly", baseDir, 1.25, IN_WINDOW)

    const sessions = await collectSessionSnapshots(registryStub([], baseDir))

    expect(sessions).toHaveLength(1)
    const [row] = sessions
    expect(row?.sessionId).toBe("sess_diskonly")
    expect(row?.profileRef).toBe("durable-prof")
    expect(row?.harness).toBe("codex")
    // Derived from the sidecar's `origin`; the index carries no sandbox*
    // coordinate, so nothing is invented.
    expect(row?.type).toBe("ci")
    expect(row?.snapshots).toHaveLength(1)
  })

  it("counts a session seen on both sides ONCE, registry fields winning", async () => {
    writeIndex(baseDir, { id: "sess_both", origin: "ci:other", restart: { harness: "codex" } as never })
    writeUsage("sess_both", baseDir, 2.5, IN_WINDOW)

    const live = {
      id: "sess_both",
      kind: "agent-cli",
      origin: "cli",
      harness: "claude-code",
      accessProfile: { profileRef: "live-prof" },
    }
    const sessions = await collectSessionSnapshots(registryStub([live], baseDir))

    expect(sessions).toHaveLength(1)
    const [row] = sessions
    expect(row?.sessionId).toBe("sess_both")
    // The registry row is authoritative: it carries the live attribution.
    expect(row?.harness).toBe("claude-code")
    expect(row?.profileRef).toBe("live-prof")
    expect(row?.type).toBe("local")
    expect(row?.snapshots).toHaveLength(1)
  })

  it("skips a forgotten sidecar and a non-agent session", async () => {
    writeIndex(baseDir, { id: "sess_forgotten" })
    writeUsage("sess_forgotten", baseDir, 9, IN_WINDOW)
    writeFileSync(join(baseDir, "sess_forgotten", ".forgotten"), "")
    writeIndex(baseDir, { id: "sess_terminal", kind: "terminal" })
    writeUsage("sess_terminal", baseDir, 9, IN_WINDOW)

    expect(await collectSessionSnapshots(registryStub([], baseDir))).toEqual([])
  })

  it("keeps counting an archived disk-only session", async () => {
    writeIndex(baseDir, { id: "sess_archived", archived: true })
    writeUsage("sess_archived", baseDir, 0.75, IN_WINDOW)

    const sessions = await collectSessionSnapshots(registryStub([], baseDir))

    expect(sessions.map(s => s.sessionId)).toEqual(["sess_archived"])
  })

  it("applies onlyIds and profileRef to the union", async () => {
    writeIndex(baseDir, {
      id: "sess_a",
      restart: { accessProfile: { profileRef: "prof-a" } } as never,
    })
    writeUsage("sess_a", baseDir, 1, IN_WINDOW)
    writeIndex(baseDir, {
      id: "sess_b",
      restart: { accessProfile: { profileRef: "prof-b" } } as never,
    })
    writeUsage("sess_b", baseDir, 1, IN_WINDOW)

    const scoped = await collectSessionSnapshots(registryStub([], baseDir), {
      onlyIds: new Set(["sess_a"]),
    })
    expect(scoped.map(s => s.sessionId)).toEqual(["sess_a"])

    const byProfile = await collectSessionSnapshots(registryStub([], baseDir), {
      profileRef: "prof-b",
    })
    expect(byProfile.map(s => s.sessionId)).toEqual(["sess_b"])
  })

  it("never matches a disk row whose sidecar carries no access profile", async () => {
    writeIndex(baseDir, { id: "sess_noprof" })
    writeUsage("sess_noprof", baseDir, 1, IN_WINDOW)

    const sessions = await collectSessionSnapshots(registryStub([], baseDir), {
      profileRef: "prof-a",
    })

    expect(sessions).toEqual([])
  })

  it("scans the store once, then reads its catalog after the TTL instead of every sidecar", async () => {
    writeIndex(baseDir, { id: "sess_diskonly" })
    writeUsage("sess_diskonly", baseDir, 1.25, IN_WINDOW)
    const registry = registryStub([], baseDir)

    await collectSessionSnapshots(registry)
    await collectSessionSnapshots(registry)
    await collectSessionSnapshots(registry)
    expect(scan).toHaveBeenCalledTimes(1)

    // A call after the cached window expires reads the catalog the scan left.
    const now = vi.mocked(Date.now)
    now.mockReturnValue(NOW + COLD_TTL_MS + 1)
    const after = await collectSessionSnapshots(registry)
    expect(scan).toHaveBeenCalledTimes(1)
    expect(after.map(s => s.sessionId)).toEqual(["sess_diskonly"])
  })
})
