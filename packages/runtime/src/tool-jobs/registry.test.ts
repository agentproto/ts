import { readFileSync } from "node:fs"
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { buildReportBlock } from "./report.js"
import { waitIo } from "./__tests__/wait-until.js"
import { createToolJobRegistry, MAX_STORED_RESULT_CHARS } from "./registry.js"
import { MAX_OPEN_TOOL_JOBS_PER_SESSION, toolJobWaitingOn, type ToolJob } from "./types.js"

let dir: string
beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), "tooljobs-")), "tool-jobs")
})
afterEach(async () => {
  await rm(join(dir, ".."), { recursive: true, force: true })
})

const tick = (): Promise<void> => new Promise(r => setTimeout(r, 25))
const input = (run: (s: AbortSignal) => Promise<unknown>, caller = "s1") => ({
  callerSessionId: caller,
  tool: "mcp_imported_call",
  targetId: "agentproto/mcp_imported_call",
  run,
})
const files = async (): Promise<string[]> => readdir(dir).catch(() => [])

describe("tool-job registry", () => {
  it("a job that settles before detach, then dropped, leaves no file and no entry", async () => {
    const reg = createToolJobRegistry({ dir })
    const seen: ToolJob[] = []
    reg.onSettle(j => seen.push(j))
    const { job, promise } = reg.start(input(async () => "fast"))
    await promise
    await tick()
    reg.drop(job.id)
    expect(reg.get(job.id)).toBeUndefined()
    expect(await files()).toEqual([])
    expect(seen).toEqual([])
    expect(reg.openCount("s1")).toBe(0)
  })

  it("idle() resolves once the record write queued by a cancel has landed", async () => {
    const reg = createToolJobRegistry({ dir })
    const { job } = reg.start(input(() => new Promise(() => {})))
    await reg.markDetached(job.id)
    const record = async (): Promise<{ status: string }> =>
      JSON.parse(await readFile(join(dir, `${job.id}.json`), "utf8")) as { status: string }
    expect((await record()).status).toBe("running")
    // Read in the same synchronous run as the cancel: the final record is written from a promise
    // reaction, so no write can land between the two.
    expect(reg.cancel(job.id, "test")).toBe(true)
    expect((JSON.parse(readFileSync(join(dir, `${job.id}.json`), "utf8")) as { status: string }).status).toBe("running")
    await reg.idle()
    expect((await record()).status).toBe("cancelled")
    // Nothing is queued any more: the directory can go without racing a write.
    await rm(join(dir, ".."), { recursive: true, force: true })
    await reg.idle()
    expect(await files()).toEqual([])
  })

  it("a detached job writes the running record, counts as open, and settles with a report callback", async () => {
    const reg = createToolJobRegistry({ dir })
    const seen: ToolJob[] = []
    reg.onSettle(j => seen.push(j))
    let release!: (v: unknown) => void
    const { job } = reg.start({ ...input(() => new Promise(r => (release = r))), label: 'alias "crm"' })
    expect(await files()).toEqual([])
    await reg.markDetached(job.id)
    const onDisk = JSON.parse(await readFile(join(dir, `${job.id}.json`), "utf8")) as ToolJob
    expect(onDisk).toMatchObject({ id: job.id, status: "running", callerSessionId: "s1", tool: "mcp_imported_call" })
    expect(onDisk.detachedAt).toBeTruthy()
    expect(reg.openCount("s1")).toBe(1)
    expect(toolJobWaitingOn(reg.get(job.id)!)).toMatchObject({ kind: "tool-job", target: { type: "job", id: job.id }, label: 'alias "crm"' })
    release({ ok: 1 })
    await tick()
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ status: "done", result: { ok: 1 } })
    expect(JSON.parse(await readFile(join(dir, `${job.id}.json`), "utf8"))).toMatchObject({ status: "done", result: { ok: 1 } })
    expect(reg.openCount("s1")).toBe(0)
    expect(reg.listByCaller("s1")).toHaveLength(1)
  })

  it("a failing detached job settles failed with its message", async () => {
    const reg = createToolJobRegistry({ dir })
    const seen: ToolJob[] = []
    reg.onSettle(j => seen.push(j))
    const { job, promise } = reg.start(input(async () => {
      throw new Error("kaput")
    }))
    await reg.markDetached(job.id)
    await promise.catch(() => {})
    await tick()
    expect(seen[0]).toMatchObject({ status: "failed", error: "kaput", failureReason: "error" })
  })

  it("a job that settled just before markDetached is still reported once", async () => {
    const reg = createToolJobRegistry({ dir })
    const seen: ToolJob[] = []
    reg.onSettle(j => seen.push(j))
    const { job, promise } = reg.start(input(async () => 5))
    await promise
    await tick()
    expect(seen).toEqual([])
    await reg.markDetached(job.id)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ status: "done", result: 5 })
  })

  it("cancel settles cancelled and aborts the job signal, and the run's late result is ignored", async () => {
    const reg = createToolJobRegistry({ dir })
    const seen: ToolJob[] = []
    reg.onSettle(j => seen.push(j))
    let signal!: AbortSignal
    let release!: (v: unknown) => void
    const { job } = reg.start(input(s => {
      signal = s
      return new Promise(r => (release = r))
    }))
    await reg.markDetached(job.id)
    expect(signal.aborted).toBe(false)
    expect(reg.cancel(job.id, "user asked")).toBe(true)
    expect(signal.aborted).toBe(true)
    release("late")
    await tick()
    expect(reg.get(job.id)).toMatchObject({ status: "cancelled", failureReason: "cancelled" })
    expect(reg.get(job.id)?.result).toBeUndefined()
    expect(seen).toHaveLength(1)
    expect(reg.cancel(job.id)).toBe(false)
    expect(reg.cancel("tj_00000000")).toBe(false)
  })

  it("timeOut settles timed-out; cancelAllForCaller settles silently", async () => {
    const reg = createToolJobRegistry({ dir })
    const seen: ToolJob[] = []
    reg.onSettle(j => seen.push(j))
    const a = reg.start(input(() => new Promise(() => {})))
    const b = reg.start(input(() => new Promise(() => {})))
    const c = reg.start(input(() => new Promise(() => {}), "s2"))
    for (const j of [a, b, c]) await reg.markDetached(j.job.id)
    expect(reg.timeOut(a.job.id)).toBe(true)
    expect(reg.cancelAllForCaller("s1")).toBe(1)
    await tick()
    expect(reg.get(a.job.id)?.status).toBe("timed-out")
    expect(reg.get(b.job.id)).toMatchObject({ status: "cancelled", failureReason: "session-killed" })
    expect(seen.map(j => j.id)).toEqual([a.job.id])
    expect(reg.openCount("s2")).toBe(1)
  })

  it("open-job list and count are per session; the cap constant is 16", async () => {
    const reg = createToolJobRegistry({ dir })
    expect(MAX_OPEN_TOOL_JOBS_PER_SESSION).toBe(16)
    for (let i = 0; i < MAX_OPEN_TOOL_JOBS_PER_SESSION; i++) {
      const { job } = reg.start(input(() => new Promise(() => {})))
      await reg.markDetached(job.id)
    }
    expect(reg.openCount("s1")).toBe(16)
    expect(reg.openJobs("s1")).toHaveLength(16)
    expect(reg.openCount("s2")).toBe(0)
  })

  it("a running record found at boot is settled failed/host-restart and reported", async () => {
    await mkdir(dir, { recursive: true })
    const rec: ToolJob = { id: "tj_deadbeef", status: "running", callerSessionId: "s9", tool: "review_run", targetId: "agentproto/review_run", startedAt: new Date(Date.now() - 60_000).toISOString(), detachedAt: new Date().toISOString() }
    const done: ToolJob = { ...rec, id: "tj_00000001", status: "done", endedAt: new Date().toISOString(), result: 1 }
    await writeFile(join(dir, "tj_deadbeef.json"), JSON.stringify(rec))
    await writeFile(join(dir, "tj_00000001.json"), JSON.stringify(done))
    await writeFile(join(dir, "junk.json"), "not json")
    const reg = createToolJobRegistry({ dir })
    const seen: ToolJob[] = []
    reg.onSettle(j => seen.push(j))
    const settled = await reg.sweepAtBoot()
    expect(settled.map(j => j.id)).toEqual(["tj_deadbeef"])
    expect(seen[0]).toMatchObject({ id: "tj_deadbeef", status: "failed", failureReason: "host-restart", callerSessionId: "s9" })
    expect(JSON.parse(await readFile(join(dir, "tj_deadbeef.json"), "utf8"))).toMatchObject({ status: "failed", failureReason: "host-restart" })
    expect(await reg.read("tj_deadbeef")).toMatchObject({ status: "failed" })
    expect((await reg.sweepAtBoot())).toEqual([])
  })

  it("the boot sweep leaves a running job owned by another live daemon process alone", async () => {
    await mkdir(dir, { recursive: true })
    const base: ToolJob = { id: "tj_00000a01", status: "running", callerSessionId: "s9", tool: "command_execute", targetId: "agentproto/command_execute", startedAt: new Date().toISOString(), detachedAt: new Date().toISOString() }
    // process.ppid is alive and is not this process; 2 ** 22 + 1 is above any pid limit used here.
    await writeFile(join(dir, "tj_00000a01.json"), JSON.stringify({ ...base, ownerPid: process.ppid }))
    await writeFile(join(dir, "tj_00000a02.json"), JSON.stringify({ ...base, id: "tj_00000a02", ownerPid: 4_194_305 }))
    await writeFile(join(dir, "tj_00000a03.json"), JSON.stringify({ ...base, id: "tj_00000a03" }))
    const reg = createToolJobRegistry({ dir })
    const settled = await reg.sweepAtBoot()
    expect(settled.map(j => j.id).sort()).toEqual(["tj_00000a02", "tj_00000a03"])
    expect(JSON.parse(await readFile(join(dir, "tj_00000a01.json"), "utf8")).status).toBe("running")
  })

  it("a job started by this process carries its pid and is not swept by a second boot", async () => {
    const reg = createToolJobRegistry({ dir })
    const { job, promise } = reg.start({ callerSessionId: "s1", tool: "t", targetId: "agentproto/t", run: () => new Promise(() => {}) })
    await reg.markDetached(job.id)
    expect(job.ownerPid).toBe(process.pid)
    expect(await reg.sweepAtBoot()).toEqual([])
    void promise
  })

  it("writes job files owner-only (0600)", async () => {
    const reg = createToolJobRegistry({ dir })
    const { job } = reg.start(input(async () => "ok"))
    await reg.markDetached(job.id)
    await tick()
    const mode = (await stat(join(dir, `${job.id}.json`))).mode & 0o777
    expect(mode).toBe(0o600)
  })

  it("persists `stopped` on a settled job's record", async () => {
    const reg = createToolJobRegistry({ dir })
    const { job } = reg.start(input(() => new Promise(() => {})))
    await reg.markDetached(job.id)
    reg.cancel(job.id)
    await tick()
    await reg.markStopped(job.id, false)
    expect(reg.get(job.id)?.stopped).toBe(false)
    expect(JSON.parse(await readFile(join(dir, `${job.id}.json`), "utf8"))).toMatchObject({ status: "cancelled", stopped: false })
  })

  it("cuts a stored result over the size cap and says so", async () => {
    const reg = createToolJobRegistry({ dir })
    const big = { content: [{ type: "text", text: "x".repeat(MAX_STORED_RESULT_CHARS + 10) }] }
    const { job, promise } = reg.start(input(async () => big))
    await reg.markDetached(job.id)
    await promise
    await tick()
    const got = reg.get(job.id)!
    expect(got.resultTruncated).toBe(true)
    const cut = got.result as { truncated: boolean; content: Array<{ type: string; text: string }> }
    expect(cut.truncated).toBe(true)
    expect(cut.content[0]!.text.length).toBe(MAX_STORED_RESULT_CHARS)
    const onDisk = JSON.parse(await readFile(join(dir, `${job.id}.json`), "utf8"))
    expect(onDisk.resultTruncated).toBe(true)
  })

  it("listStored finds a caller's settled jobs on disk, as a restarted daemon would", async () => {
    const first = createToolJobRegistry({ dir })
    const a = first.start(input(async () => "one", "s1"))
    const b = first.start(input(async () => "two", "s2"))
    await first.markDetached(a.job.id)
    await first.markDetached(b.job.id)
    await a.promise
    await tick()
    const restarted = createToolJobRegistry({ dir })
    expect(restarted.listByCaller("s1")).toEqual([])
    const stored = await restarted.listStored("s1")
    expect(stored.map(j => j.id)).toEqual([a.job.id])
    expect(stored[0]).toMatchObject({ status: "done", result: "one" })
  })

  it("serialises the running write and the settle rewrite of one job", async () => {
    const reg = createToolJobRegistry({ dir })
    for (let i = 0; i < 20; i++) {
      const { job } = reg.start(input(async () => "fast"))
      const detach = reg.markDetached(job.id)
      await detach
    }
    await tick()
    await tick()
    for (const name of await files()) {
      const rec = JSON.parse(await readFile(join(dir, name), "utf8"))
      expect(rec.status, name).toBe("done")
    }
  })

  it("repeated reads never serialise a settled result again", async () => {
    const reg = createToolJobRegistry({ dir })
    const result = { content: [{ type: "text", text: "x".repeat(50_000) }] }
    const { job, promise } = reg.start(input(async () => result))
    await reg.markDetached(job.id)
    await promise
    await tick()
    const spy = vi.spyOn(JSON, "stringify")
    for (let i = 0; i < 50; i++) {
      reg.get(job.id)
      reg.openCount("s1")
      reg.openJobs("s1")
      reg.listByCaller("s1")
    }
    const onResult = spy.mock.calls.filter(c => c[0] === result || (c[0] as { content?: unknown } | undefined)?.content === result.content)
    spy.mockRestore()
    expect(onResult).toHaveLength(0)
  })

  it("keeps the in-memory copy of an oversized result cut, and its isError", async () => {
    const reg = createToolJobRegistry({ dir })
    const big = { isError: true, content: [{ type: "text", text: "y".repeat(MAX_STORED_RESULT_CHARS + 5) }] }
    const { job, promise } = reg.start(input(async () => big))
    await reg.markDetached(job.id)
    await promise
    await tick()
    const got = reg.get(job.id)!
    expect(got.resultTruncated).toBe(true)
    expect((got.result as { isError?: boolean }).isError).toBe(true)
    expect(JSON.stringify(got.result).length).toBeLessThan(MAX_STORED_RESULT_CHARS + 1_000)
  })

  it("openCount follows detach, settle, cancel and drop", async () => {
    const reg = createToolJobRegistry({ dir })
    let finish!: () => void
    const a = reg.start(input(() => new Promise<void>(r => (finish = r))))
    expect(reg.openCount("s1")).toBe(0)
    const b = reg.start(input(() => new Promise(() => {})))
    const detaching = reg.markDetached(b.job.id)
    expect(reg.openCount("s1")).toBe(1)
    await detaching
    await reg.markDetached(a.job.id)
    expect(reg.openCount("s1")).toBe(2)
    expect(reg.openJobs("s1").map(j => j.id).sort()).toEqual([a.job.id, b.job.id].sort())
    finish()
    await a.promise
    await tick()
    expect(reg.openCount("s1")).toBe(1)
    expect(reg.cancel(b.job.id)).toBe(true)
    expect(reg.openCount("s1")).toBe(0)
    const c = reg.start(input(() => new Promise(() => {})))
    reg.drop(c.job.id)
    expect(reg.openCount("s1")).toBe(0)
    const d = reg.start(input(() => new Promise(() => {}), "s2"))
    await reg.markDetached(d.job.id)
    expect(reg.openCount("s2")).toBe(1)
    expect(reg.cancelAllForCaller("s2")).toBe(1)
    expect(reg.openCount("s2")).toBe(0)
  })

  it("tightens an existing job file and directory when it rewrites them", async () => {
    const first = createToolJobRegistry({ dir })
    const { job } = first.start(input(() => new Promise(() => {})))
    await first.markDetached(job.id)
    const file = join(dir, `${job.id}.json`)
    await chmod(file, 0o644)
    await chmod(dir, 0o755)
    await first.markStopped(job.id, "unknown")
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await stat(dir)).mode & 0o777).toBe(0o700)
  })

  it("a cut result keeps _meta.ui so the report still names the UI resource", async () => {
    const reg = createToolJobRegistry({ dir })
    const big = {
      content: [{ type: "text", text: "z".repeat(MAX_STORED_RESULT_CHARS + 5) }],
      structuredContent: { a: 1 },
      _meta: { ui: { resourceUri: "ui://x" }, other: "dropped" },
    }
    const { job, promise } = reg.start(input(async () => big))
    await reg.markDetached(job.id)
    await promise
    await tick()
    const got = reg.get(job.id)!
    const result = got.result as { _meta?: { ui?: unknown; other?: unknown }; structuredContent?: unknown }
    expect(result._meta).toEqual({ ui: { resourceUri: "ui://x" } })
    expect(result.structuredContent).toBeUndefined()
    expect(buildReportBlock(got)).toContain("UI resource")
  })

  describe("moveCaller (the caller row was superseded)", { timeout: 30_000 }, () => {
    const record = async (id: string): Promise<ToolJob> => JSON.parse(await readFile(join(dir, `${id}.json`), "utf8")) as ToolJob

    it("moves an open job: caller, open sets, durable record, one listener call", async () => {
      const reg = createToolJobRegistry({ dir })
      const moves: Array<[string, string]> = []
      reg.onCallerMoved((j, from) => moves.push([j.id, from]))
      const { job } = reg.start(input(() => new Promise(() => {})))
      await reg.markDetached(job.id)
      expect(reg.moveCaller("s1", "s2")).toEqual([job.id])
      expect(reg.openCount("s1")).toBe(0)
      expect(reg.openCount("s2")).toBe(1)
      expect(reg.openJobs("s2").map(j => j.id)).toEqual([job.id])
      expect(reg.listByCaller("s1")).toEqual([])
      expect(moves).toEqual([[job.id, "s1"]])
      await waitIo(async () => expect((await record(job.id)).callerSessionId).toBe("s2"))
      // The job still settles and reports once, to the new caller.
      const seen: ToolJob[] = []
      reg.onSettle(j => seen.push(j))
      reg.cancel(job.id)
      await waitIo(() => expect(seen.map(j => j.callerSessionId)).toEqual(["s2"]))
      expect(reg.openCount("s2")).toBe(0)
      await waitIo(async () => expect((await record(job.id)).status).toBe("cancelled"))
      expect((await record(job.id)).callerSessionId).toBe("s2")
    })

    it("a job not detached yet changes caller and is counted for the successor when it detaches", async () => {
      const reg = createToolJobRegistry({ dir })
      const { job } = reg.start(input(() => new Promise(() => {})))
      expect(reg.moveCaller("s1", "s2")).toEqual([job.id])
      expect(await files()).toEqual([])
      await reg.markDetached(job.id)
      expect(reg.openCount("s1")).toBe(0)
      expect(reg.openCount("s2")).toBe(1)
      expect((await record(job.id)).callerSessionId).toBe("s2")
    })

    it("a job that settled but whose settle was not announced yet is reported to the successor", async () => {
      const reg = createToolJobRegistry({ dir })
      const seen: ToolJob[] = []
      reg.onSettle(j => seen.push(j))
      const { job } = reg.start(input(() => new Promise(() => {})))
      await reg.markDetached(job.id)
      reg.cancel(job.id)
      // `cancel` settled the record synchronously; the announcement follows the file write.
      expect(seen).toEqual([])
      expect(reg.moveCaller("s1", "s2")).toEqual([job.id])
      await waitIo(() => expect(seen.map(j => j.callerSessionId)).toEqual(["s2"]))
    })

    it("a settled, announced job stays with its caller unless it is named in alsoIds", async () => {
      const reg = createToolJobRegistry({ dir })
      const a = reg.start(input(() => new Promise(() => {})))
      const b = reg.start(input(() => new Promise(() => {})))
      await reg.markDetached(a.job.id)
      await reg.markDetached(b.job.id)
      reg.cancel(a.job.id)
      reg.cancel(b.job.id)
      await waitIo(async () => expect((await record(b.job.id)).status).toBe("cancelled"))
      await tick()
      expect(reg.moveCaller("s1", "s2", [b.job.id])).toEqual([b.job.id])
      expect(reg.get(a.job.id)?.callerSessionId).toBe("s1")
      await waitIo(async () => expect((await record(b.job.id)).callerSessionId).toBe("s2"))
    })

    it("another caller's jobs and a move onto itself change nothing", async () => {
      const reg = createToolJobRegistry({ dir })
      const mine = reg.start(input(() => new Promise(() => {}), "s1"))
      const other = reg.start(input(() => new Promise(() => {}), "s3"))
      await reg.markDetached(mine.job.id)
      await reg.markDetached(other.job.id)
      expect(reg.moveCaller("s1", "s1")).toEqual([])
      expect(reg.moveCaller("s9", "s2")).toEqual([])
      expect(reg.openCount("s1")).toBe(1)
      expect(reg.openCount("s3")).toBe(1)
    })
  })

  // A settled entry stays in the map for the retention window (24 h). The run's abort listener
  // closes over the whole call: in the daemon, a detached MCP call's per-request server (~6 MB),
  // found pinned this way by the 23/12 heap snapshots (entries -> controller -> signal ->
  // onJobAbort -> McpServer). Settling must release the controller.
  it("a settled job no longer pins what its run's abort listener closes over", async () => {
    setFlagsFromString("--expose-gc")
    const gc = runInNewContext("gc") as () => void
    const reg = createToolJobRegistry({ dir })
    let held!: WeakRef<object>
    let release!: (v: unknown) => void
    const { job } = reg.start(
      input(signal => {
        const callState = { server: new Array(10_000).fill("x") }
        held = new WeakRef(callState)
        signal.addEventListener("abort", () => void callState.server.length, { once: true })
        return new Promise(r => (release = r))
      }),
    )
    await reg.markDetached(job.id)
    release({ ok: 1 })
    await tick()
    expect(reg.get(job.id)).toMatchObject({ status: "done", result: { ok: 1 } })
    for (let i = 0; i < 3; i++) {
      gc()
      await tick()
    }
    expect(held.deref()).toBeUndefined()
    // The entry itself is still served for the retention window.
    expect(reg.get(job.id)?.status).toBe("done")
  })

  it("cancel and time-out still abort a running job after the controller is released on settle", async () => {
    const reg = createToolJobRegistry({ dir })
    const signals: AbortSignal[] = []
    const a = reg.start(input(signal => (signals.push(signal), new Promise(() => {}))))
    const b = reg.start(input(signal => (signals.push(signal), new Promise(() => {}))))
    const c = reg.start(input(signal => (signals.push(signal), new Promise(() => {})), "s2"))
    for (const { job } of [a, b, c]) await reg.markDetached(job.id)
    expect(reg.cancel(a.job.id)).toBe(true)
    expect(reg.timeOut(b.job.id)).toBe(true)
    expect(reg.cancelAllForCaller("s2")).toBe(1)
    expect(signals.map(s => s.aborted)).toEqual([true, true, true])
    // A second cancel of a settled job is refused and does not throw.
    expect(reg.cancel(a.job.id)).toBe(false)
  })
})
