/**
 * The cold catalog (`cold-catalog.ts`): one file listing every session of a
 * store, built once from the sidecars and kept up to date by the writes that
 * change it. Hermetic: every store is a temp dir.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  backfillSessionIndexesAndCatalog,
  CATALOG_ACTIVITY_REFRESH_MS,
  coldCatalogPath,
  noteSessionGone,
  noteSessionIndex,
  readColdCatalog,
  resetColdCatalogListing,
} from "../cold-catalog.js"
import { isForgottenSessionAsync, markSessionForgotten, resetColdSessionCache } from "../cold-list.js"
import type { SessionIndexEntry } from "../index-store.js"
import { createSessionsRegistry } from "../sessions.js"

let store: string

const entry = (id: string, overrides: Partial<SessionIndexEntry> = {}): SessionIndexEntry => ({
  id,
  kind: "agent-cli",
  status: "exited",
  alive: false,
  startedAt: "2026-05-01T10:00:00.000Z",
  ...overrides,
})

const writeSidecar = (e: SessionIndexEntry): void => {
  mkdirSync(join(store, e.id), { recursive: true })
  writeFileSync(join(store, e.id, "index.json"), JSON.stringify(e))
}

const read = () => readColdCatalog(store, id => isForgottenSessionAsync(id, store))
const lines = (): string[] => readFileSync(coldCatalogPath(store), "utf8").split("\n").filter(Boolean)

beforeEach(() => {
  store = mkdtempSync(join(tmpdir(), "cold-catalog-"))
  resetColdSessionCache()
})

afterEach(() => {
  resetColdSessionCache()
  rmSync(store, { recursive: true, force: true })
})

describe("readColdCatalog", () => {
  it("builds the file once from the sidecars, without the transcript text", async () => {
    writeSidecar(entry("sess_a", { label: "a", lastUserPrompt: { ts: "t", text: "long prompt" }, lastOutputText: "long answer" }))
    expect(existsSync(coldCatalogPath(store))).toBe(false)
    expect((await read()).map(e => e.id)).toEqual(["sess_a"])
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).not.toContain("long prompt")
    expect(lines()[0]).not.toContain("long answer")
  })

  it("answers nothing, and writes nothing, for a store that does not exist", async () => {
    rmSync(store, { recursive: true, force: true })
    expect(await read()).toEqual([])
    expect(existsSync(store)).toBe(false)
  })

  it("keeps the last state of a session, and drops a forgotten one", async () => {
    writeSidecar(entry("sess_a", { label: "old" }))
    writeSidecar(entry("sess_b"))
    await read()
    noteSessionIndex(entry("sess_a", { label: "new" }), store)
    markSessionForgotten("sess_b", store)
    expect((await read()).map(e => [e.id, e.label])).toEqual([["sess_a", "new"]])
  })

  it("lists the store again when its directory changed: a new session is read, a deleted one dropped", async () => {
    writeSidecar(entry("sess_a"))
    writeSidecar(entry("sess_b"))
    await read()
    rmSync(join(store, "sess_b"), { recursive: true })
    writeSidecar(entry("sess_c", { label: "late" }))
    // Some file systems keep a coarse directory time: the reset forces the listing.
    resetColdCatalogListing()
    expect((await read()).map(e => e.id).sort()).toEqual(["sess_a", "sess_c"])
    // What the listing learned is in the file: the next read needs no listing to agree.
    expect(lines().some(l => l.includes("sess_c"))).toBe(true)
    expect(lines().some(l => l.includes('"sess_b","gone":true'))).toBe(true)
  })

  it("takes the full entry the boot backfill writes for a session catalogued from its transcript", async () => {
    mkdirSync(join(store, "sess_bare"), { recursive: true })
    writeFileSync(join(store, "sess_bare", "events.jsonl"), JSON.stringify({ seq: 1, ts: "2026-05-01T10:00:00.000Z", kind: "user-prompt", text: "x" }) + "\n")
    expect((await read()).map(e => [e.id, e.label])).toEqual([["sess_bare", undefined]])

    const descriptor = { id: "sess_bare", kind: "agent-cli", status: "exited", workspaceSlug: "default", command: "", pid: null, startedAt: "2026-05-01T10:00:00.000Z", label: "from-backfill" }
    expect((await backfillSessionIndexesAndCatalog(store, { descriptors: [descriptor as never] })).created).toBe(1)
    expect((await read()).map(e => [e.id, e.label])).toEqual([["sess_bare", "from-backfill"]])
  })

  it("does not hide for good a directory that was empty when listed", async () => {
    writeSidecar(entry("sess_a"))
    await read()
    mkdirSync(join(store, "sess_later"))
    resetColdCatalogListing()
    expect((await read()).map(e => e.id)).toEqual(["sess_a"])
    expect(lines().some(l => l.includes("sess_later"))).toBe(false)

    // Its sidecar arrives without going through this process (another tool, a
    // restart in between): the next listing reads it.
    writeSidecar(entry("sess_later", { label: "late" }))
    resetColdCatalogListing()
    expect((await read()).map(e => [e.id, e.label]).sort()).toEqual([["sess_a", undefined], ["sess_later", "late"]])
  })

  it("never loses a line to a torn one before it", async () => {
    writeSidecar(entry("sess_a"))
    await read()
    appendFileSync(coldCatalogPath(store), '\n{"id":"sess_torn","kind":')
    // The directory listing would find `sess_b` with its disk label: only the
    // appended line carries "noted".
    writeSidecar(entry("sess_b", { label: "disk" }))
    noteSessionIndex(entry("sess_b", { label: "noted" }), store)
    expect((await read()).map(e => [e.id, e.label]).sort()).toEqual([["sess_a", undefined], ["sess_b", "noted"]])
  })

  it("rewrites the file once superseded lines outnumber the sessions", async () => {
    writeSidecar(entry("sess_a"))
    await read()
    for (let i = 0; i < 1_100; i++) noteSessionIndex(entry("sess_a", { label: `l${i}` }), store)
    expect(lines().length).toBeGreaterThan(1_100)
    expect((await read()).map(e => e.label)).toEqual(["l1099"])
    expect(lines()).toHaveLength(1)
  })
})

describe("noteSessionIndex", () => {
  it("skips an identical line, and a running session's activity-only change for a while", async () => {
    writeSidecar(entry("sess_a"))
    await read()
    const t0 = Date.UTC(2026, 5, 1)
    const running = (at: string, turns: number) =>
      entry("sess_a", { status: "running", alive: true, lastActivityAt: at, turnsCompleted: turns })

    noteSessionIndex(running("2026-06-01T00:00:00.000Z", 1), store, t0)
    noteSessionIndex(running("2026-06-01T00:00:00.000Z", 1), store, t0 + 1)
    noteSessionIndex(running("2026-06-01T00:00:01.000Z", 2), store, t0 + 1_000)
    expect(lines()).toHaveLength(2)

    // A change that is not activity (a rename) is kept at once …
    noteSessionIndex({ ...running("2026-06-01T00:00:02.000Z", 2), label: "renamed" }, store, t0 + 2_000)
    expect(lines()).toHaveLength(3)
    // … activity is kept again once the refresh window has passed …
    noteSessionIndex({ ...running("2026-06-01T00:06:00.000Z", 9), label: "renamed" }, store, t0 + CATALOG_ACTIVITY_REFRESH_MS + 2_000)
    expect(lines()).toHaveLength(4)
    // … and the end of the session always is.
    noteSessionIndex(entry("sess_a", { label: "renamed", lastActivityAt: "2026-06-01T00:06:01.000Z", turnsCompleted: 9 }), store, t0 + CATALOG_ACTIVITY_REFRESH_MS + 2_001)
    expect(lines()).toHaveLength(5)
    expect((await read())[0]).toMatchObject({ status: "exited", turnsCompleted: 9, label: "renamed" })
  })

  it("writes nothing before the catalog exists: the build reads the sidecars", () => {
    noteSessionIndex(entry("sess_a"), store)
    noteSessionGone("sess_a", store)
    expect(existsSync(coldCatalogPath(store))).toBe(false)
  })

  it("is fed by the registry's own sidecar writes", async () => {
    await read()
    const tmp = mkdtempSync(join(tmpdir(), "cold-catalog-reg-"))
    const reg = createSessionsRegistry({ persistPath: join(tmp, "sessions.json"), transcriptDir: store })
    try {
      const harness = { sessionId: "acp", async *send(): AsyncIterable<never> {}, async cancel() {}, async close() {} }
      const id = reg.spawnAgent({ workspaceSlug: "default", cwd: tmp, agentSession: harness as never, adapterSlug: "fake", label: "from-the-registry" }).id
      expect(lines().some(l => l.includes(id) && l.includes("from-the-registry"))).toBe(true)
    } finally {
      await reg.shutdown()
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
