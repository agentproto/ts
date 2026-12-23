/**
 * Module-scope background-job machinery shared by the MCP tools whose work
 * can outlast an MCP caller's request timeout (~60 s): `branch_gc`,
 * `worktree_gc`, `session_wrapup_plan`.
 *
 * Each tool owns one registry, created at MODULE scope: the daemon builds a
 * NEW McpServer per MCP connection and calls `registerSessionTools` on each,
 * so a registry created inside that function would be invisible to a
 * `*_status` poll arriving on another connection. A finished job's result is
 * also written to `<dir>/<id>.json`, so a poll survives eviction from the
 * map and a daemon restart; finished jobs older than 1 h are dropped (map
 * entry + file) when a new job starts, and the directory itself is swept for
 * stale files on every start (a restarted daemon's empty map never evicts a
 * pre-restart file by id).
 *
 * NOTE: by default every finished run — including an ordinary blocking call —
 * allocates a job entry and writes its result to disk, even though the caller
 * never sees a `jobId`. A registry created with `lazyFile` (the tool-job
 * registry) writes nothing until the id is surfaced; the six existing tools
 * keep the eager behaviour on purpose.
 */

import { randomBytes } from "node:crypto"
import { chmod, mkdir, readdir, readFile, stat, unlink } from "node:fs/promises"
import { join } from "node:path"
import { writeFileAtomic } from "./atomic-write.js"

const JOB_RETENTION_MS = 3_600_000
/** Statuses a job can hold. `cancelled` and `timed-out` are only reached through
 *  {@link BackgroundJobRegistry.settle} (tool jobs); the six GC / wrap-up tools
 *  still only ever see `running`, `done` and `failed`. */
export type BackgroundJobStatus = "running" | "done" | "failed" | "cancelled" | "timed-out"
export const JOB_POLL_AFTER_MS = 30_000

/** How far a running job got, as last reported by its run (`start`'s `report`). */
export interface BackgroundJobProgress {
  done: number
  total: number
  /** The item the run finished last (e.g. a worktree path). */
  current?: string
}

export interface BackgroundJob<T> {
  id: string
  status: BackgroundJobStatus
  startedAt: string
  startedMs: number
  endedAt?: string
  result?: T
  /** Set only once the result file was actually written (the write is
   *  best-effort). The sole source of a `resultPath` a view may announce:
   *  while a job runs — or when the write failed — no such file exists. */
  resultPath?: string
  error?: string
  /** Latest progress the run reported; absent until it reports any. */
  progress?: BackgroundJobProgress
  /** Session that started the job (tool jobs); absent for the GC tools. */
  callerSessionId?: string
  /** Set once the job id was handed to a caller ({@link BackgroundJobRegistry.surface}).
   *  Only meaningful for a registry created with `lazyFile`. */
  surfacedAt?: string
}

/** Per-run options of {@link BackgroundJobRegistry.start}. */
export interface BackgroundJobStartOptions<T> {
  callerSessionId?: string
  /** Called once, after the job left `running` and its file (if any) was
   *  written or skipped. */
  onSettle?: (job: BackgroundJob<T>) => void
}

/** Registry-level options. */
export interface BackgroundJobRegistryOptions<T> {
  idPrefix: string
  defaultDir: string
  /** How long a settled job (map entry + file) is kept. Default 1 h. */
  retentionMs?: number
  /**
   * No result file for a run whose id was never handed out. When true, `start`
   * writes nothing; {@link BackgroundJobRegistry.surface} writes
   * `fileBody(job)` (so a `running` record can exist), and a settle rewrites
   * it while the job is surfaced. Default false: every finished run writes its
   * result file, which the six existing tools rely on (their `wait: false` and
   * `waitMs`-timeout paths hand out a jobId a later `*_status` poll reads).
   */
  lazyFile?: boolean
  /** Body of the job file. Default: the job's `result`. */
  fileBody?: (job: BackgroundJob<T>) => unknown
}

export interface BackgroundJobRegistry<T> {
  /** Point the registry at another jobs dir (tests). Last write wins. */
  setDir(dir: string): void
  dir(): string
  resultPathFor(id: string): string
  get(id: string): BackgroundJob<T> | undefined
  /** Register + start `run`; the returned promise is the run itself. `run`
   *  may call `report` as it goes; the latest value shows in `progressView`. */
  start(
    run: (report: (progress: BackgroundJobProgress) => void) => Promise<T>,
    opts?: BackgroundJobStartOptions<T>,
  ): {
    job: BackgroundJob<T>
    promise: Promise<T>
  }
  /** Force a running job into a terminal status other than the run's own
   *  outcome (`cancelled`, `timed-out`, or `failed` with a reason). The run's
   *  later settlement is ignored. `false` when unknown or already settled. */
  settle(id: string, status: Exclude<BackgroundJobStatus, "running">, error?: string): boolean
  /** The job id was handed to a caller: from now on its file is written
   *  (`lazyFile` registries), now and on settle. Resolves once written. */
  surface(id: string): Promise<void>
  /** Rewrite the file of a surfaced lazy job with its current body (queued behind any write in flight). */
  rewrite(id: string): Promise<void>
  /** Resolves once every file write queued so far (record on detach, rewrite on
   *  settle or move) has landed. A caller that removes the jobs directory (a
   *  test, a shutdown) awaits this first, or a write still in flight races the
   *  removal. */
  idle(): Promise<void>
  /** Forget a job and its file at once (a call that finished before it was
   *  surfaced). Settle callbacks do not fire for a dropped job. */
  drop(id: string): void
  /** Every job currently in memory. */
  list(): BackgroundJob<T>[]
  /** Read a finished job's result file. Only a well-formed id may touch the
   *  filesystem, so a crafted id like `../x` can never escape the jobs dir.
   *  `undefined` when the id is malformed or the file is missing. */
  readResultFile(id: string): Promise<T | undefined>
  /** The fire-and-drop payload for `wait: false` / a `waitMs` timeout. Carries
   *  no `resultPath`: the result file only exists once the job is done, and
   *  the done view announces it. */
  backgroundView(job: BackgroundJob<T>, followUp: { tool: string; hint: string }): object
  /** The `*_status` view for a still-running or failed job. */
  progressView(job: BackgroundJob<T>): object
}

export function createBackgroundJobRegistry<T>(opts: BackgroundJobRegistryOptions<T>): BackgroundJobRegistry<T> {
  const retentionMs = opts.retentionMs ?? JOB_RETENTION_MS
  const fileBody = opts.fileBody ?? ((job: BackgroundJob<T>): unknown => job.result)
  const jobs = new Map<string, BackgroundJob<T>>()
  const listeners = new Map<string, (job: BackgroundJob<T>) => void>()
  // Weak: a dropped job's flag dies with the job, so nothing accumulates with call volume.
  const dropped = new WeakSet<BackgroundJob<T>>()
  /** Write the file of a surfaced lazy job on settle; a job dropped while the
   *  write was in flight leaves no file behind. */
  const rewriteSurfaced = async (job: BackgroundJob<T>): Promise<void> => {
    if (!opts.lazyFile || !job.surfacedAt) return
    await writeJobFile(job)
    if (dropped.has(job) && job.resultPath) void unlink(job.resultPath).catch(() => {})
  }
  // Writes of one job are chained: the `running` record and the settle rewrite can never
  // interleave on the same path. Files are owner-only (results can hold sensitive output).
  const writeChains = new Map<string, Promise<void>>()
  const writeJobFile = (job: BackgroundJob<T>): Promise<void> => {
    const doWrite = async (): Promise<void> => {
      const jobsDir = dir()
      const resultPath = join(jobsDir, `${job.id}.json`)
      try {
        await mkdir(jobsDir, { recursive: true, mode: 0o700 })
        // Atomic: a reader never sees an empty or half-written result (the rename also replaces a
        // file an earlier version left world-readable with an owner-only one).
        await writeFileAtomic(resultPath, JSON.stringify(fileBody(job)))
        // `mode` only applies on create: tighten a directory left by an earlier version.
        await chmod(jobsDir, 0o700).catch(() => {})
        job.resultPath = resultPath
      } catch {
        // Best effort: the in-memory job still carries the result.
      }
    }
    const next = (writeChains.get(job.id) ?? Promise.resolve()).then(doWrite)
    writeChains.set(job.id, next)
    void next.then(() => {
      if (writeChains.get(job.id) === next) writeChains.delete(job.id)
    })
    return next
  }
  let dirOverride: string | undefined
  const dir = (): string => dirOverride ?? opts.defaultDir
  const resultPathFor = (id: string): string => join(dir(), `${id}.json`)
  const idPattern = new RegExp(`^${opts.idPrefix}[0-9a-f]{8}$`)

  const sweepStaleFiles = async (): Promise<void> => {
    try {
      const jobsDir = dir()
      const names = await readdir(jobsDir)
      const cutoff = Date.now() - retentionMs
      await Promise.all(
        names.map(async name => {
          const filePath = join(jobsDir, name)
          try {
            const info = await stat(filePath)
            if (info.mtimeMs < cutoff) await unlink(filePath)
          } catch {
            // Best effort — a concurrent sweep/writer may have already
            // removed or replaced it.
          }
        }),
      )
    } catch {
      // Directory may not exist yet (no job has ever finished) — fine.
    }
  }

  return {
    setDir(d) {
      dirOverride = d
    },
    dir,
    resultPathFor,
    get: id => jobs.get(id),
    start(run, startOpts) {
      const startedMs = Date.now()
      for (const [k, j] of jobs) {
        if (j.endedAt && startedMs - Date.parse(j.endedAt) >= retentionMs) {
          jobs.delete(k)
          if (j.resultPath) void unlink(j.resultPath).catch(() => {})
        }
      }
      void sweepStaleFiles()
      const job: BackgroundJob<T> = {
        id: `${opts.idPrefix}${randomBytes(4).toString("hex")}`,
        status: "running",
        startedAt: new Date(startedMs).toISOString(),
        startedMs,
        ...(startOpts?.callerSessionId !== undefined ? { callerSessionId: startOpts.callerSessionId } : {}),
      }
      jobs.set(job.id, job)
      if (startOpts?.onSettle) listeners.set(job.id, startOpts.onSettle)
      const finish = (): void => {
        const cb = listeners.get(job.id)
        listeners.delete(job.id)
        if (cb && !dropped.has(job)) cb(job)
      }
      const promise = run(progress => {
        if (job.status === "running") job.progress = { ...progress }
      })
      void promise.then(
        async result => {
          if (job.status !== "running" || dropped.has(job)) return
          // Held in memory at once (a caller paging the result it was just
          // handed must not race the write below); `status` still flips to
          // `done` only after the file is saved, so a `resultPath` reported by
          // a status view points at a file that actually exists.
          job.result = result
          if (!opts.lazyFile) {
            await writeJobFile(job)
            if (job.status !== "running" || dropped.has(job)) {
              if (dropped.has(job) && job.resultPath) void unlink(job.resultPath).catch(() => {})
              return
            }
          }
          job.status = "done"
          job.endedAt = new Date().toISOString()
          // A surfaced lazy job has a `running` record on disk: rewrite it.
          await rewriteSurfaced(job)
          finish()
        },
        async err => {
          if (job.status !== "running" || dropped.has(job)) return
          job.status = "failed"
          job.endedAt = new Date().toISOString()
          job.error = err instanceof Error ? err.message : String(err)
          await rewriteSurfaced(job)
          finish()
        },
      )
      return { job, promise }
    },
    settle(id, status, error) {
      const job = jobs.get(id)
      if (!job || job.status !== "running") return false
      job.status = status
      job.endedAt = new Date().toISOString()
      if (error !== undefined) job.error = error
      void (async () => {
        await rewriteSurfaced(job)
        const cb = listeners.get(job.id)
        listeners.delete(job.id)
        if (cb && !dropped.has(job)) cb(job)
      })()
      return true
    },
    async surface(id) {
      const job = jobs.get(id)
      if (!job || job.surfacedAt) return
      job.surfacedAt = new Date().toISOString()
      if (opts.lazyFile) await writeJobFile(job)
    },
    async idle() {
      // One macrotask first: a settle or a move queues its write from a promise
      // reaction, which has run by then; then wait for every chain, until none is left.
      for (;;) {
        await new Promise<void>(resolve => setImmediate(resolve))
        if (writeChains.size === 0) return
        await Promise.allSettled([...writeChains.values()])
      }
    },
    async rewrite(id) {
      const job = jobs.get(id)
      if (!job || !opts.lazyFile || !job.surfacedAt || dropped.has(job)) return
      await writeJobFile(job)
    },
    drop(id) {
      const job = jobs.get(id)
      if (!job) return
      dropped.add(job)
      listeners.delete(id)
      jobs.delete(id)
      if (job.resultPath) void unlink(job.resultPath).catch(() => {})
    },
    list: () => [...jobs.values()],
    async readResultFile(id) {
      if (!idPattern.test(id)) return undefined
      try {
        return JSON.parse(await readFile(resultPathFor(id), "utf8")) as T
      } catch {
        return undefined
      }
    },
    backgroundView: (job, followUp) => ({
      jobId: job.id,
      status: "running",
      startedAt: job.startedAt,
      followUp: { tool: followUp.tool, args: { jobId: job.id }, pollAfterMs: JOB_POLL_AFTER_MS, hint: followUp.hint },
    }),
    progressView: job =>
      job.status !== "running" && job.status !== "done"
        ? { jobId: job.id, status: job.status, endedAt: job.endedAt, error: job.error }
        : {
            jobId: job.id,
            status: job.status,
            startedAt: job.startedAt,
            elapsedMs: Date.now() - job.startedMs,
            ...(job.progress ? { progress: job.progress } : {}),
            followUp: { pollAfterMs: JOB_POLL_AFTER_MS },
          },
  }
}

/**
 * Wait for `promise` up to `waitMs`; resolves `true` when the window elapsed
 * first (caller should return the background view), `false` when the run
 * settled inside it (fulfilled OR rejected — the caller re-awaits the
 * promise to surface either). The timer is cleared as soon as the run
 * settles, so a 40 s timer is not left alive on a 2 s job.
 */
export function timedOutWaiting(promise: Promise<unknown>, waitMs: number): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const handle = setTimeout(() => resolve(true), waitMs)
    const settled = (): void => {
      clearTimeout(handle)
      resolve(false)
    }
    promise.then(settled, settled)
  })
}
