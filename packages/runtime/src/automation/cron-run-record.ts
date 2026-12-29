import { dirname } from "node:path"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import type { CronRun } from "./cron-action.js"

export const MAX_RUNS_PER_JOB = 50

export function ledgerPath(persistPath: string): string {
  return `${persistPath}.runs.json`
}

export function loadRuns(path: string): Map<string, CronRun[]> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map()
    const runs = new Map<string, CronRun[]>()
    for (const [jobId, value] of Object.entries(parsed)) {
      if (Array.isArray(value)) {
        runs.set(jobId, value.filter((run): run is CronRun =>
          run && typeof run.runId === "string" && run.jobId === jobId &&
          typeof run.startedAt === "string" && typeof run.endedAt === "string" &&
          typeof run.ok === "boolean" && typeof run.result === "string",
        ).slice(-MAX_RUNS_PER_JOB))
      }
    }
    return runs
  } catch {
    return new Map()
  }
}

export function saveRuns(runs: Map<string, CronRun[]>, path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(runs), null, 2) + "\n", "utf8")
    renameSync(tmp, path)
  } catch {
    // Match job persistence: a disk failure must not crash the daemon.
  }
}
