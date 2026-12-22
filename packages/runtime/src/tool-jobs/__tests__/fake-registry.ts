import {
  type DetachResolution,
  type DetachResolveInput,
  type ToolJob,
  type ToolJobRegistry,
  type ToolJobSettleListener,
} from "../types.js"

/** In-memory ToolJobRegistry for wrapper tests. */
export function createFakeRegistry(): ToolJobRegistry & { dropped: string[]; reports: ToolJob[] } {
  const jobs = new Map<string, ToolJob>()
  const ctl = new Map<string, AbortController>()
  const detached = new Set<string>()
  const listeners = new Set<ToolJobSettleListener>()
  const dropped: string[] = []
  const reports: ToolJob[] = []
  let n = 0
  const settle = (id: string, patch: Partial<ToolJob>): void => {
    const job = jobs.get(id)
    if (!job || job.status !== "running" || !detached.has(id)) return
    Object.assign(job, patch, { endedAt: new Date().toISOString() })
    for (const l of listeners) l(job)
  }
  const reg: ToolJobRegistry & { dropped: string[]; reports: ToolJob[] } = {
    dropped,
    reports,
    start(input) {
      const id = `tj_${(++n).toString(16).padStart(8, "0")}`
      const job: ToolJob = {
        id,
        status: "running",
        callerSessionId: input.callerSessionId,
        tool: input.tool,
        targetId: input.targetId,
        args: input.args,
        startedAt: new Date().toISOString(),
      }
      jobs.set(id, job)
      const c = new AbortController()
      ctl.set(id, c)
      const promise = input.run(c.signal)
      promise.then(
        result => settle(id, { status: "done", result }),
        error => settle(id, { status: "failed", error: String(error), failureReason: "error" }),
      )
      return { job, promise }
    },
    async markDetached(id) {
      const job = jobs.get(id)
      if (!job) return undefined
      detached.add(id)
      job.detachedAt = new Date().toISOString()
      return job
    },
    drop(id) {
      if (detached.has(id)) return
      jobs.delete(id)
      dropped.push(id)
    },
    get: id => jobs.get(id),
    listByCaller: (c, o) =>
      [...jobs.values()].filter(j => j.callerSessionId === c && detached.has(j.id) && (!o?.openOnly || j.status === "running")),
    openJobs: c => [...jobs.values()].filter(j => j.callerSessionId === c && detached.has(j.id) && j.status === "running"),
    openCount: c => reg.openJobs(c).length,
    cancel(id) {
      const job = jobs.get(id)
      if (!job || job.status !== "running") return false
      ctl.get(id)!.abort()
      if (detached.has(id)) settle(id, { status: "cancelled", failureReason: "cancelled" })
      return true
    },
    cancelAllForCaller: () => 0,
    timeOut: () => false,
    onSettle(l) {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    sweepAtBoot: async () => [],
    read: async id => jobs.get(id),
  }
  reg.onSettle(j => reports.push(j))
  return reg
}

/** A minimal resolver for wrapper tests: call arg, else config, else never. */
export function fakeResolve(i: DetachResolveInput): DetachResolution {
  if (!i.callerSessionId) return { mode: "never", afterMs: 0, layer: "floor", reason: "no-caller" }
  if (i.tool.startsWith("tool_job_")) return { mode: "never", afterMs: 0, layer: "floor", reason: "tool-job-tool" }
  if (i.tool === "approval_consume") return { mode: "never", afterMs: 0, layer: "floor", reason: "approval-resolution" }
  const s = i.callArg ? { mode: i.callArg, afterMs: i.config?.[i.targetId]?.afterMs } : i.config?.[i.targetId]
  const mode = s?.mode ?? "never"
  return { mode, afterMs: mode === "always" ? 0 : (s?.afterMs ?? 15_000), layer: "config" }
}
