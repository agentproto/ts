/**
 * A view of the scheduler that leaves out what a job's last runs said, for a job that acted for an app a caller may not reach: the text
 * of a run is what the tool returned. The scheduler itself (ticks, the registrar) keeps the full records.
 */
import type { CronJob, CronScheduler } from "./cron-scheduler.js"

export function withHiddenOutput(inner: CronScheduler, hidden: (jobId: string) => boolean): CronScheduler {
  const job = (j: CronJob): CronJob => {
    if (!hidden(j.id) || j.lastResult === undefined) return j
    const { lastResult: _gone, ...rest } = j
    return rest
  }
  return {
    ...inner,
    create: async input => job(await inner.create(input)),
    update: async (id, patch, editor) => job(await inner.update(id, patch, editor)),
    list: () => inner.list().map(job),
    get: id => { const j = inner.get(id); return j === undefined ? undefined : job(j) },
    runs: input => {
      const page = inner.runs(input)
      return { ...page, runs: page.runs.map(r => (hidden(r.jobId) ? { ...r, result: "", error: undefined, reason: undefined, declaredFailure: undefined } : r)) }
    },
    run: async (id, opts) => {
      const handle = await inner.run(id, opts)
      return hidden(id) && handle.result !== undefined ? { ...handle, result: undefined } : handle
    },
  }
}
