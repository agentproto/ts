import { chmod, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { createBackgroundJobRegistry } from "./background-jobs.js"

/** A job may still be writing its result when a test ends: retry the removal instead of failing with ENOTEMPTY. */
const RM_OPTS = { recursive: true, force: true, maxRetries: 10, retryDelay: 25 } as const
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "bgjobs-"))
})
afterEach(async () => {
  await rm(dir, RM_OPTS)
})

/** Waits for the real state, not for a delay: the job has left `running`, and every write of its result file has landed. */
const settled = async (reg: { idle(): Promise<void> }, job: { status: string }): Promise<void> => {
  await vi.waitFor(() => expect(job.status).not.toBe("running"), { timeout: 10_000 })
  await reg.idle()
}

describe("default (eager) registry: the six existing tools", () => {
  it("writes a result file for every finished run and reads it back", async () => {
    const reg = createBackgroundJobRegistry<{ n: number }>({ idPrefix: "wgc_", defaultDir: dir })
    const { job, promise } = reg.start(async () => ({ n: 1 }))
    await promise
    await settled(reg, job)
    expect(job.status).toBe("done")
    expect(await readdir(dir)).toEqual([`${job.id}.json`])
    expect(await reg.readResultFile(job.id)).toEqual({ n: 1 })
  })

  it("marks a rejected run failed with its message", async () => {
    const reg = createBackgroundJobRegistry<number>({ idPrefix: "wgc_", defaultDir: dir })
    const { job, promise } = reg.start(async () => {
      throw new Error("boom")
    })
    await promise.catch(() => {})
    await settled(reg, job)
    expect(job.status).toBe("failed")
    expect(job.error).toBe("boom")
  })

  it("keeps its 1 h retention by default", async () => {
    const reg = createBackgroundJobRegistry<number>({ idPrefix: "wgc_", defaultDir: dir })
    const { job, promise } = reg.start(async () => 1)
    await promise
    await settled(reg, job)
    job.endedAt = new Date(Date.now() - 2 * 3_600_000).toISOString()
    const second = reg.start(async () => 2)
    expect(reg.get(job.id)).toBeUndefined()
    await second.promise
    await settled(reg, second.job) // let its result file land before the directory is removed
  })
})

describe("drop on an eager registry", () => {
  it("a job dropped while running writes no file when it settles, and fires no callback", async () => {
    let release!: (v: number) => void
    const seen: string[] = []
    const reg = createBackgroundJobRegistry<number>({ idPrefix: "wgc_", defaultDir: dir })
    const { job } = reg.start(() => new Promise<number>(r => (release = r)), { onSettle: j => seen.push(j.status) })
    reg.drop(job.id)
    release(1)
    await reg.idle()
    expect(await readdir(dir).catch(() => [])).toEqual([])
    expect(seen).toEqual([])
    expect(reg.get(job.id)).toBeUndefined()
  })
})

describe("lazyFile registry (tool jobs)", () => {
  const lazy = (extra: object = {}) =>
    createBackgroundJobRegistry<number>({ idPrefix: "tj_", defaultDir: dir, lazyFile: true, ...extra })

  it("leaves no file and, once dropped, no entry for a run that never surfaced", async () => {
    const reg = lazy()
    const { job, promise } = reg.start(async () => 1)
    await promise
    await settled(reg, job)
    reg.drop(job.id)
    expect(reg.get(job.id)).toBeUndefined()
    expect(await readdir(dir).catch(() => [])).toEqual([])
  })

  it("writes the record at surface time and rewrites it on settle", async () => {
    let release!: (v: number) => void
    const reg = lazy({ fileBody: (j: { status: string; result?: number }) => ({ status: j.status, result: j.result }) })
    const { job } = reg.start(() => new Promise<number>(r => (release = r)))
    await reg.surface(job.id)
    expect(JSON.parse(await readFile(join(dir, `${job.id}.json`), "utf8"))).toMatchObject({ status: "running" })
    release(7)
    await settled(reg, job)
    expect(JSON.parse(await readFile(join(dir, `${job.id}.json`), "utf8"))).toEqual({ status: "done", result: 7 })
  })

  it("settle() forces cancelled, ignores the run's later outcome and calls onSettle once", async () => {
    let release!: (v: number) => void
    const seen: string[] = []
    const reg = lazy()
    const { job } = reg.start(() => new Promise<number>(r => (release = r)), {
      callerSessionId: "s1",
      onSettle: j => seen.push(j.status),
    })
    expect(job.callerSessionId).toBe("s1")
    expect(reg.settle(job.id, "cancelled", "stop")).toBe(true)
    expect(reg.settle(job.id, "cancelled")).toBe(false)
    release(1)
    await reg.idle()
    expect(job.status).toBe("cancelled")
    expect(job.result).toBeUndefined()
    expect(seen).toEqual(["cancelled"])
    expect(reg.progressView(job)).toMatchObject({ status: "cancelled", error: "stop" })
  })

  it("a surfaced job dropped during its settle write leaves no file", async () => {
    let release!: (v: number) => void
    const reg = lazy()
    const { job } = reg.start(() => new Promise<number>(r => (release = r)))
    await reg.surface(job.id)
    release(1)
    // Let the settle handler run up to its file write (mkdir is real I/O, so
    // it is still suspended inside the write), then drop the job.
    await Promise.resolve()
    await Promise.resolve()
    expect(job.status).toBe("done")
    expect(job.resultPath).toBeUndefined()
    reg.drop(job.id)
    await reg.idle()
    // The write may have landed before the drop: the drop then removes the file on its own, outside the write chain.
    await vi.waitFor(async () => expect(await readdir(dir).catch(() => [])).toEqual([]), { timeout: 10_000 })
  })

  it("honours a longer retention", async () => {
    const reg = lazy({ retentionMs: 24 * 3_600_000 })
    const { job, promise } = reg.start(async () => 1)
    await promise
    await settled(reg, job)
    job.endedAt = new Date(Date.now() - 2 * 3_600_000).toISOString()
    reg.start(async () => 2)
    expect(reg.get(job.id)).toBeDefined()
  })

  it("a dropped run that settles later leaves no trace: no entry, no file, no callback", async () => {
    let release!: (v: number) => void
    const seen: string[] = []
    const reg = lazy()
    const { job } = reg.start(() => new Promise<number>(r => (release = r)), { onSettle: j => seen.push(j.status) })
    reg.drop(job.id)
    release(1)
    await reg.idle()
    expect(reg.list()).toEqual([])
    expect(reg.get(job.id)).toBeUndefined()
    expect(reg.settle(job.id, "cancelled")).toBe(false)
    expect(seen).toEqual([])
    expect(await readdir(dir).catch(() => [])).toEqual([])
  })

  it("writes job files owner-only (0600) and the directory 0700", async () => {
    const reg = lazy()
    const { job, promise } = reg.start(async () => 1)
    reg.surface(job.id)
    await promise
    await settled(reg, job)
    expect((await stat(join(dir, `${job.id}.json`))).mode & 0o777).toBe(0o600)
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
  })

  it("rewrites overlapping writes of one job in order: the last state wins", async () => {
    const reg = lazy({ fileBody: (j: { status: string }) => ({ status: j.status, note: (j as { note?: string }).note }) })
    const { job, promise } = reg.start(async () => 1)
    reg.surface(job.id)
    await promise
    const writes: Promise<void>[] = []
    for (let i = 0; i < 10; i++) {
      ;(job as { note?: string }).note = `n${i}`
      writes.push(reg.rewrite(job.id))
    }
    // Wait for the chain to flush: a fixed sleep raced the ten queued writes on a slow disk.
    await Promise.all(writes)
    const rec = JSON.parse(await readFile(join(dir, `${job.id}.json`), "utf8"))
    expect(rec.note).toBe("n9")
    expect(rec.status).toBe("done")
  })

  it("tightens a directory and file that an earlier version left world-readable", async () => {
    const reg = lazy()
    const { job, promise } = reg.start(async () => 1)
    reg.surface(job.id)
    await promise
    await settled(reg, job)
    const file = join(dir, `${job.id}.json`)
    await chmod(file, 0o644)
    await chmod(dir, 0o755)
    await reg.rewrite(job.id)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
  })
})
