/**
 * The tool-job registry (docs/design/tool-call-detach.md, section 4).
 *
 * Built on `createBackgroundJobRegistry` (lazy-file mode): a run that finishes
 * before it was detached leaves no map entry and no file; a detached job has a
 * durable `running` record at `<dir>/<id>.json` from the moment the caller is
 * told its id, rewritten when it settles. Nothing here is wired into the
 * daemon: the wrapper and the boot sweep call it.
 */

import { chmod, mkdir, readdir, readFile, unlink } from "node:fs/promises"
import { join } from "node:path"

import { agentprotoHome } from "../agentproto-home.js"
import { writeFileAtomic } from "../automation/atomic-write.js"
import { createBackgroundJobRegistry, type BackgroundJob } from "../automation/background-jobs.js"
import {
  TOOL_JOB_ID_PREFIX,
  TOOL_JOB_RETENTION_MS,
  type ToolJob,
  type ToolJobFailureReason,
  type ToolJobRegistry,
  type ToolJobSettleListener,
  type ToolJobStartInput,
} from "./types.js"

export interface ToolJobRegistryOptions {
  /** Directory of the job records. Default `<agentprotoHome>/tool-jobs`. */
  dir?: string
  /** Retention of a settled job. Default 24 h. */
  retentionMs?: number
}

interface Entry {
  job: ToolJob
  /** The job's abort controller, held only while the job runs. A settled entry stays in the map
   *  for the retention window (24 h), and the run's abort listeners close over the whole call
   *  (for a detached MCP call: its per-request server, ~6 MB): holding the controller past the
   *  settle kept all of that alive for a day. Released at the settle transition (`sync`). */
  controller?: AbortController
  /** Set when a settle must not be reported (the caller session was killed). */
  silent?: boolean
  reason?: ToolJobFailureReason
  /** Settled before it was detached: reported as soon as it detaches. */
  settledBeforeDetach?: boolean
  /** Resolves `settled` once the outcome is stored and settle listeners ran. */
  resolveSettled: (job: ToolJob) => void
  /** The settle was announced to the listeners (or deliberately silent): its report is out of the registry's hands. */
  reported?: boolean
  /** The outcome was copied (and the result cut) once: later reads do no work. */
  final?: boolean
}

export interface ToolJobRegistryImpl extends ToolJobRegistry {
  /** Point the registry at another directory (tests). */
  setDir(dir: string): void
  dir(): string
  /** Resolves once the record writes queued so far have landed (await it before removing the directory). */
  idle(): Promise<void>
}

const STATUS_REASON: Record<string, ToolJobFailureReason | undefined> = {
  failed: "error",
  cancelled: "cancelled",
  "timed-out": "timed-out",
}

/** A stored result over this many characters is cut (the file and the memory copy both). */
export const MAX_STORED_RESULT_CHARS = 1_000_000

/** Serialise once, at the settle transition; keep the original `isError` and a text part when cutting. */
function cutResult(result: unknown): { result: unknown; truncated: boolean } {
  let text: string | undefined
  try {
    text = JSON.stringify(result)
  } catch {
    text = undefined
  }
  if (text === undefined || text.length <= MAX_STORED_RESULT_CHARS) return { result, truncated: false }
  const note = `The result was larger than ${MAX_STORED_RESULT_CHARS} characters: only its first characters are kept (structuredContent is dropped).`
  const rec = typeof result === "object" && result !== null ? (result as { isError?: unknown; _meta?: { ui?: unknown } }) : undefined
  const isError = rec?.isError === true
  // `_meta.ui` stays so the report still says a UI resource exists; `structuredContent` is dropped.
  const ui = rec?._meta?.ui
  return {
    truncated: true,
    result: {
      ...(isError ? { isError: true } : {}),
      ...(ui !== undefined && ui !== null ? { _meta: { ui } } : {}),
      content: [{ type: "text", text: text.slice(0, MAX_STORED_RESULT_CHARS) }],
      truncated: true,
      originalChars: text.length,
      note,
    },
  }
}

/** True when a process with this pid exists (EPERM means it exists, owned by someone else). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function createToolJobRegistry(opts: ToolJobRegistryOptions = {}): ToolJobRegistryImpl {
  const entries = new Map<string, Entry>()
  const listeners = new Set<ToolJobSettleListener>()
  const moveListeners = new Set<(job: ToolJob, fromSessionId: string) => void>()
  /** Detached, still running jobs per caller: counted at detach, removed at settle. No scan, no serialisation. */
  const open = new Map<string, Set<string>>()
  const closeOpen = (job: ToolJob): void => {
    const set = open.get(job.callerSessionId)
    if (!set) return
    set.delete(job.id)
    if (set.size === 0) open.delete(job.callerSessionId)
  }

  const bg = createBackgroundJobRegistry<unknown>({
    idPrefix: TOOL_JOB_ID_PREFIX,
    defaultDir: opts.dir ?? join(agentprotoHome(), "tool-jobs"),
    retentionMs: opts.retentionMs ?? TOOL_JOB_RETENTION_MS,
    lazyFile: true,
    fileBody: bgJob => {
      const entry = entries.get(bgJob.id)
      return entry ? sync(entry, bgJob) : bgJob.result
    },
  })

  /** Copy the background job's outcome into the tool-job record. */
  function sync(entry: Entry, bgJob: BackgroundJob<unknown>): ToolJob {
    const job = entry.job
    if (entry.final) return job
    job.status = bgJob.status
    if (bgJob.endedAt) job.endedAt = bgJob.endedAt
    if (bgJob.status === "done") {
      const cut = cutResult(bgJob.result)
      job.result = cut.result
      if (cut.truncated) job.resultTruncated = true
      // The in-memory background copy is cut too: the size cap holds in memory as well as on disk.
      bgJob.result = cut.result
    }
    if (bgJob.error !== undefined) job.error = bgJob.error
    if (bgJob.status !== "running" && bgJob.status !== "done") {
      job.failureReason = entry.reason ?? STATUS_REASON[bgJob.status]
    }
    if (bgJob.status !== "running") {
      entry.final = true
      // Nothing aborts a settled job: drop the controller (and, through its signal, the run's
      // listeners and everything they close over). `cancel`/`timeOut` read it before settling.
      entry.controller = undefined
      closeOpen(job)
    }
    return job
  }

  const notify = (job: ToolJob): void => {
    for (const listener of [...listeners]) {
      try {
        listener(job)
      } catch {
        // A listener must not break the others or the registry.
      }
    }
  }

  const live = (id: string): Entry | undefined => {
    const entry = entries.get(id)
    if (!entry) return undefined
    const bgJob = bg.get(id)
    if (!bgJob) {
      entries.delete(id)
      return undefined
    }
    // The background job flips first and the settle hook runs after the file
    // write: keep the visible record in step with it.
    sync(entry, bgJob)
    return entry
  }

  const detachedEntries = (caller: string): Entry[] =>
    [...entries.keys()]
      .map(live)
      .filter((e): e is Entry => e !== undefined && e.job.callerSessionId === caller && e.job.detachedAt !== undefined)

  const settleHook = (bgJob: BackgroundJob<unknown>): void => {
    const entry = entries.get(bgJob.id)
    if (!entry) return
    const job = sync(entry, bgJob)
    if (!job.detachedAt) {
      // Settled before the wrapper decided: it will `drop` it, or detach it
      // (then it is reported at that point).
      entry.settledBeforeDetach = true
      return
    }
    entry.reported = true
    if (!entry.silent) notify(job)
    entry.resolveSettled(job)
  }

  const dirOf = (): string => bg.dir()

  return {
    setDir: d => bg.setDir(d),
    idle: () => bg.idle(),
    dir: dirOf,

    start(input: ToolJobStartInput) {
      for (const id of [...entries.keys()]) live(id)
      const controller = new AbortController()
      // A synchronous throw of `run` becomes a rejection, so the job settles instead of staying running.
      const { job: bgJob, promise } = bg.start(() => new Promise<unknown>(resolve => resolve(input.run(controller.signal))), {
        callerSessionId: input.callerSessionId,
        onSettle: settleHook,
      })
      let resolveSettled!: (job: ToolJob) => void
      const settled = new Promise<ToolJob>(resolve => (resolveSettled = resolve))
      const job: ToolJob = {
        id: bgJob.id,
        status: "running",
        callerSessionId: input.callerSessionId,
        tool: input.tool,
        targetId: input.targetId,
        ...(input.args !== undefined ? { args: input.args } : {}),
        startedAt: bgJob.startedAt,
        ownerPid: process.pid,
        ...(input.label !== undefined ? { label: input.label } : {}),
      }
      entries.set(job.id, { job, controller, resolveSettled })
      return { job, promise, settled }
    },

    async markDetached(id) {
      const entry = live(id)
      if (!entry) return undefined
      if (entry.job.detachedAt) return entry.job
      entry.job.detachedAt = new Date().toISOString()
      // Counted open from this synchronous moment (before any await), so a cap check just before
      // the call cannot be passed by a parallel call.
      if (entry.job.status === "running") {
        const set = open.get(entry.job.callerSessionId) ?? new Set<string>()
        set.add(id)
        open.set(entry.job.callerSessionId, set)
      }
      const bgJob = bg.get(id)!
      // The record is durable before the caller learns the id. A job that
      // already settled is written in its final state.
      await bg.surface(id)
      if (bgJob.status !== "running" && entry.settledBeforeDetach) {
        entry.settledBeforeDetach = false
        entry.reported = true
        sync(entry, bgJob)
        if (!entry.silent) notify(entry.job)
        entry.resolveSettled(entry.job)
      }
      return entry.job
    },

    drop(id) {
      const entry = entries.get(id)
      if (!entry || entry.job.detachedAt) return
      entries.delete(id)
      bg.drop(id)
    },

    get: id => live(id)?.job,

    listByCaller(caller, o) {
      return detachedEntries(caller)
        .map(e => e.job)
        .filter(j => !o?.openOnly || j.status === "running")
        .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    },

    openJobs: caller =>
      [...(open.get(caller) ?? [])].map(id => entries.get(id)?.job).filter((j): j is ToolJob => j !== undefined && j.status === "running"),
    openCount: caller => open.get(caller)?.size ?? 0,

    cancel(id, reason) {
      const entry = live(id)
      if (!entry || entry.job.status !== "running") return false
      entry.reason = "cancelled"
      const controller = entry.controller
      const ok = bg.settle(id, "cancelled", reason ?? "cancelled")
      if (ok) {
        live(id)
        controller?.abort(new Error(reason ?? "tool job cancelled"))
      }
      return ok
    },

    timeOut(id, reason) {
      const entry = live(id)
      if (!entry || entry.job.status !== "running") return false
      entry.reason = "timed-out"
      const controller = entry.controller
      const ok = bg.settle(id, "timed-out", reason ?? "timed out")
      if (ok) {
        live(id)
        controller?.abort(new Error(reason ?? "tool job timed out"))
      }
      return ok
    },

    cancelAllForCaller(caller) {
      let n = 0
      for (const id of [...entries.keys()]) {
        const entry = live(id)
        if (!entry || entry.job.callerSessionId !== caller || entry.job.status !== "running") continue
        entry.silent = true
        entry.reason = "session-killed"
        const controller = entry.controller
        if (bg.settle(entry.job.id, "cancelled", "session killed")) {
          live(entry.job.id)
          controller?.abort(new Error("session killed"))
          n++
        }
      }
      return n
    },

    moveCaller(from, to, alsoIds = []) {
      if (from === to) return []
      const also = new Set(alsoIds)
      const moved: ToolJob[] = []
      for (const id of [...entries.keys()]) {
        const entry = live(id)
        if (!entry || entry.job.callerSessionId !== from) continue
        const job = entry.job
        const detached = job.detachedAt !== undefined
        const isOpen = detached && job.status === "running"
        // A job still inside the threshold has no record and no open slot yet: it only changes caller,
        // so `markDetached` counts it for the successor and writes the record under its id.
        // A job that settled but whose settle was not announced yet (its record is being written) is
        // still owed a report: it moves too, or the announcement would go to the superseded row.
        if (detached && !isOpen && !also.has(id) && entry.reported === true) continue
        if (isOpen) closeOpen(job)
        job.callerSessionId = to
        if (isOpen) {
          const set = open.get(to) ?? new Set<string>()
          set.add(id)
          open.set(to, set)
        }
        if (detached) void bg.rewrite(id).catch(() => undefined)
        moved.push(job)
      }
      for (const job of moved) {
        for (const listener of [...moveListeners]) {
          try {
            listener(job, from)
          } catch {
            // A listener must not break the others or the registry.
          }
        }
      }
      return moved.map(j => j.id)
    },

    onCallerMoved(listener) {
      moveListeners.add(listener)
      return () => {
        moveListeners.delete(listener)
      }
    },

    onSettle(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    async sweepAtBoot() {
      const settled: ToolJob[] = []
      let names: string[] = []
      try {
        names = await readdir(dirOf())
      } catch {
        return settled
      }
      const idRe = new RegExp(`^${TOOL_JOB_ID_PREFIX}[0-9a-f]{8}\\.json$`)
      for (const name of names.filter(n => idRe.test(n))) {
        const path = join(dirOf(), name)
        let record: ToolJob
        try {
          record = JSON.parse(await readFile(path, "utf8")) as ToolJob
        } catch {
          continue
        }
        if (record.status !== "running") {
          const ended = record.endedAt ? Date.parse(record.endedAt) : NaN
          if (Number.isFinite(ended) && Date.now() - ended >= (opts.retentionMs ?? TOOL_JOB_RETENTION_MS)) {
            await unlink(path).catch(() => {})
          }
          continue
        }
        // Another daemon process on the same home directory may still own this job.
        if (entries.has(record.id) || (record.ownerPid !== undefined && record.ownerPid !== process.pid && pidAlive(record.ownerPid))) continue
        record.status = "failed"
        record.failureReason = "host-restart"
        record.error = "The daemon restarted while this job was running; its outcome is unknown."
        record.endedAt = new Date().toISOString()
        await writeRecord(record, dirOf())
        settled.push(record)
        notify(record)
      }
      return settled
    },

    async markStopped(id, stopped) {
      const entry = live(id)
      if (!entry) return
      entry.job.stopped = stopped
      // A settled job's record is rewritten with the field (queued behind any write in flight).
      await bg.rewrite(id)
    },

    async listStored(caller) {
      let names: string[] = []
      try {
        names = await readdir(dirOf())
      } catch {
        return []
      }
      const idRe = new RegExp(`^${TOOL_JOB_ID_PREFIX}[0-9a-f]{8}\\.json$`)
      const out: ToolJob[] = []
      for (const name of names.filter(n => idRe.test(n))) {
        try {
          const rec = JSON.parse(await readFile(join(dirOf(), name), "utf8")) as ToolJob
          if (rec.callerSessionId === caller && rec.detachedAt !== undefined) out.push(rec)
        } catch {
          // A torn or foreign file is not a job.
        }
      }
      return out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    },

    async read(id) {
      const mem = live(id)
      if (mem) return mem.job
      return (await bg.readResultFile(id)) as ToolJob | undefined
    },
  }

  async function writeRecord(job: ToolJob, dir: string = dirOf()): Promise<void> {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFileAtomic(join(dir, `${job.id}.json`), JSON.stringify(job))
      await chmod(dir, 0o700).catch(() => {})
    } catch {
      // Best effort: the in-memory record still serves `get`.
    }
  }
}

/** The module-scope registry of the daemon. Created at module scope for the
 *  same reason as the GC job registries: the daemon builds one MCP server per
 *  connection, and a job must be visible from another connection. */
export const toolJobRegistry: ToolJobRegistryImpl = createToolJobRegistry()
