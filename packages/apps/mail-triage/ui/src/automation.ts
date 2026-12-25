/**
 * What the Agents and Workflows pages read from the host: the agreement rules
 * in force, the app's routines as the host registered them, the latest
 * workflow runs, and "Run now". Every call goes through the bridge; a failed
 * read is reported as not measured by the caller, never as an empty list.
 */
import { APP_ID, callApp } from "./bridge.js"
import type { AppManifest, ManifestRoutine } from "./manifest.js"

const rec = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined)

/** The rows of a list result: a bare array, or the array under one of the given keys. */
function rows(raw: unknown, ...keys: string[]): unknown[] {
  if (Array.isArray(raw)) return raw
  for (const key of keys) {
    const value = rec(raw)[key]
    if (Array.isArray(value)) return value
  }
  return []
}

/* ------------------------------------------------------- agreement rules */

/** The mode pinned on this host per app tool id; a tool with no pin is absent. */
export async function loadToolModes(manifest: AppManifest): Promise<Record<string, string>> {
  const modes = rec(rec(await callApp("tool_modes_get", {})).modes)
  const out: Record<string, string> = {}
  for (const tool of manifest.tools) {
    const entry = modes[`app:${APP_ID}/${tool.id}`]
    const mode = typeof entry === "string" ? entry : str(rec(entry).mode)
    if (mode) out[tool.id] = mode
  }
  return out
}

/* --------------------------------------------------------------- routines */

export interface RoutineView {
  /** The id the manifest declares. */
  id: string
  /** The id the host lists it under, the one `routine_trigger` takes; undefined when the host does not list it. */
  ref?: string
  enabled?: boolean
  /** The schedule in its own words (cron expression, interval, rule); undefined when unknown. */
  schedule?: string
}

function scheduleText(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw
  const s = rec(raw)
  return str(s.cron) ?? str(s.every) ?? str(s.rrule) ?? str(s.on) ?? str(s.kind)
}

/** Whether a host routine entry is this app's routine `id`. */
export function isAppRoutine(entry: Record<string, unknown>, id: string): boolean {
  const listed = str(entry.id)
  if (!listed) return false
  if (listed === `${APP_ID}/${id}`) return true
  return entry.owner === `app:${APP_ID}` && (listed === id || listed.endsWith(`/${id}`))
}

/** The manifest's routines, each with what the host says of it. */
export async function loadRoutines(routines: ManifestRoutine[]): Promise<RoutineView[]> {
  if (routines.length === 0) return []
  const listed = rows(await callApp("routine_list", {}), "routines", "items").map(rec)
  return routines.map(r => {
    const entry = listed.find(e => isAppRoutine(e, r.id))
    if (!entry) return { id: r.id }
    const schedule = scheduleText(entry.schedule)
    return {
      id: r.id,
      ref: str(entry.id)!,
      ...(typeof entry.enabled === "boolean" ? { enabled: entry.enabled } : {}),
      ...(schedule ? { schedule } : {}),
    }
  })
}

/* ------------------------------------------------------------------ runs */

export interface WorkflowRunView {
  runId: string
  workflowId: string
  status: string
  startedAt?: string
  /** The session that ran it; undefined while unknown. */
  session?: string
}

const RUNS_PER_WORKFLOW = 5

/**
 * Whether a run's `workflowId` names this app's workflow `id`: the bare id the
 * app registry lists it under, or the id scoped by this app. No suffix match,
 * so another app's `@other/<id>` is not ours.
 */
export function isWorkflow(workflowId: string, id: string): boolean {
  return workflowId === id || workflowId === `${APP_ID}/${id}`
}

function startedMs(run: WorkflowRunView): number {
  const ms = run.startedAt ? Date.parse(run.startedAt) : NaN
  return Number.isNaN(ms) ? 0 : ms
}

/**
 * The session of a `workflow_status` answer. The run carries no top-level
 * session (`WorkflowRun` in packages/run/src/run-types.ts): each step has its
 * own `stages[].steps[].sessionId`, and a finished run lists them under
 * `result.sessionIds`. Takes the first step's, else the first listed.
 */
export function runSessionId(status: unknown): string | undefined {
  const run = rec(status)
  const stages = Array.isArray(run.stages) ? run.stages : []
  for (const stage of stages) {
    const steps = rec(stage).steps
    for (const step of Array.isArray(steps) ? steps : []) {
      const id = str(rec(step).sessionId)
      if (id) return id
    }
  }
  const ids = rec(run.result).sessionIds
  return Array.isArray(ids) ? str(ids[0]) : undefined
}

async function sessionOf(runId: string): Promise<string | undefined> {
  try {
    return runSessionId(await callApp("workflow_status", { runId }))
  } catch {
    return undefined
  }
}

/** The latest runs of each workflow the manifest declares, newest first, each with its session. */
export async function loadWorkflowRuns(manifest: AppManifest): Promise<Record<string, WorkflowRunView[]>> {
  const all = rows(await callApp("workflow_list", {}), "items", "runs").flatMap(row => {
    const r = rec(row)
    const runId = str(r.runId)
    const workflowId = str(r.workflowId)
    if (!runId || !workflowId) return []
    const startedAt = typeof r.startedAt === "number" ? new Date(r.startedAt).toISOString() : str(r.startedAt)
    return [{ runId, workflowId, status: str(r.status) ?? "", ...(startedAt ? { startedAt } : {}) }]
  })
  const out: Record<string, WorkflowRunView[]> = {}
  for (const wf of manifest.workflows) {
    const mine = all.filter(r => isWorkflow(r.workflowId, wf.id)).sort((a, b) => startedMs(b) - startedMs(a)).slice(0, RUNS_PER_WORKFLOW)
    out[wf.id] = await Promise.all(
      mine.map(async run => {
        const session = await sessionOf(run.runId)
        return session ? { ...run, session } : run
      }),
    )
  }
  return out
}

/* --------------------------------------------------------------- run now */

/** The run id a `routine_trigger` summary names: the summary is the target tool's own answer. */
export function runIdFromSummary(summary: string): string | undefined {
  try {
    const id = str(rec(JSON.parse(summary)).runId)
    if (id) return id
  } catch {
    // Not JSON: look for the field in the text.
  }
  return /"runId"\s*:\s*"([^"]+)"/.exec(summary)?.[1]
}

export interface RunNowResult {
  runId?: string
  session?: string
}

/**
 * Fires a routine now, the same target its schedule fires. The run id is the
 * one the trigger's summary names, and its session comes from
 * `workflow_status`. When the summary names no run (an agent target, or a
 * tool that does not say), no run and no session are returned: guessing from
 * the host's latest runs could show another run's session. Throws when the
 * trigger fails.
 */
export async function runRoutineNow(ref: string): Promise<RunNowResult> {
  const res = rec(await callApp("routine_trigger", { routineId: ref }))
  if (res.ok === false) throw new Error(str(res.summary) ?? "routine trigger failed")
  const runId = runIdFromSummary(str(res.summary) ?? "")
  if (!runId) return {}
  const session = await sessionOf(runId)
  return { runId, ...(session ? { session } : {}) }
}
