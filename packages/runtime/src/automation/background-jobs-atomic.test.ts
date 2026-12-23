import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Simulates the window in which a non-atomic `writeFile` has truncated its target but not yet
// written the body: the explicit rewrite first empties whatever path it is given, then waits.
const gate = vi.hoisted(() => {
  const state = { calls: 0, release: () => {}, truncated: undefined as Promise<void> | undefined, markTruncated: () => {} }
  const hold = new Promise<void>(r => (state.release = r))
  state.truncated = new Promise<void>(r => (state.markTruncated = r))
  return { ...state, hold }
})

vi.mock("node:fs/promises", async orig => {
  const real = await orig<typeof import("node:fs/promises")>()
  return {
    ...real,
    writeFile: async (...a: Parameters<typeof real.writeFile>) => {
      // Target the rewrite the test queues explicitly: its body carries the note "second".
      if (String(a[1]).includes('"second"') && ++gate.calls === 1) {
        await real.writeFile(a[0], "", { mode: 0o600 })
        gate.markTruncated()
        await gate.hold
      }
      return real.writeFile(...a)
    },
  }
})

import { createBackgroundJobRegistry } from "./background-jobs.js"

/** A job may still be writing its result when a test ends: retry the removal instead of failing with ENOTEMPTY. */
const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 25 } as const
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bgj-atomic-"))
})
afterEach(async () => {
  await rm(dir, RM_OPTS)
})

describe("result file writes are atomic", () => {
  it("a reader never sees an empty or partial file while a rewrite is in flight", async () => {
    const reg = createBackgroundJobRegistry<number>({
      idPrefix: "tj_",
      defaultDir: dir,
      lazyFile: true,
      fileBody: j => ({ status: j.status, note: (j as { note?: string }).note }),
    })
    const { job, promise } = reg.start(async () => 1)
    await reg.surface(job.id)
    await promise
    const file = join(dir, `${job.id}.json`)
    const before = JSON.parse(await readFile(file, "utf8"))
    ;(job as { note?: string }).note = "second"
    const second = reg.rewrite(job.id)
    await gate.truncated
    // The second write is mid-flight. Whatever it truncated, the result path still holds a whole file.
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(before)
    gate.release()
    await second
    expect(JSON.parse(await readFile(file, "utf8")).note).toBe("second")
    expect((await readdir(dir)).filter(n => n.endsWith(".tmp"))).toEqual([])
  })
})
