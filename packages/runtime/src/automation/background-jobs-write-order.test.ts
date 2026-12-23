import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const gate = vi.hoisted(() => {
  const state = { started: [] as string[], release: () => {}, first: undefined as Promise<void> | undefined }
  state.first = new Promise<void>(r => (state.release = r))
  return state
})

vi.mock("node:fs/promises", async orig => {
  const real = await orig<typeof import("node:fs/promises")>()
  return {
    ...real,
    writeFile: async (...a: Parameters<typeof real.writeFile>) => {
      const n = gate.started.push(String(a[1]))
      if (n === 1) await gate.first
      return real.writeFile(...a)
    },
  }
})

import { createBackgroundJobRegistry } from "./background-jobs.js"

/** A job may still be writing its result when a test ends: retry the removal instead of failing with ENOTEMPTY. */
const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 25 } as const
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bgj-order-"))
})
afterEach(async () => {
  await rm(dir, RM_OPTS)
})

describe("writes of one job file", () => {
  it("the settle rewrite starts only after the running write finished", async () => {
    const reg = createBackgroundJobRegistry<number>({ idPrefix: "tj_", defaultDir: dir, lazyFile: true })
    let finish!: (v: number) => void
    const { job, promise } = reg.start(() => new Promise<number>(r => (finish = r)))
    const surfaced = reg.surface(job.id)
    await new Promise(r => setTimeout(r, 20))
    expect(gate.started).toHaveLength(1)
    finish(1)
    await new Promise(r => setTimeout(r, 50))
    // The first write is still blocked: the second one must not have started.
    expect(gate.started).toHaveLength(1)
    gate.release()
    await surfaced
    await promise
    await new Promise(r => setTimeout(r, 50))
    expect(gate.started).toHaveLength(2)
    expect(JSON.parse(gate.started[1]!)).toBe(1)
  })
})
