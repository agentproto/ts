/**
 * Workflows page: the workflows and routines of the manifest, the latest runs
 * of each workflow with the session that ran it, and "Run now" on a routine.
 * Pure renderer: data in, HTML out.
 */
import { escapeHtml } from "@agentproto/app-shell"
import type { RoutineView, WorkflowRunView } from "../automation.js"
import type { AppManifest, ManifestWorkflow } from "../manifest.js"
import { t, type StringKey } from "../strings/index.js"
import { formatDate, formatTime, notMeasured } from "./history.js"

export type RunsState = { kind: "loading" } | { kind: "error" } | { kind: "ready"; runs: Record<string, WorkflowRunView[]> }
export type RoutinesState = { kind: "loading" } | { kind: "error" } | { kind: "ready"; routines: RoutineView[] }
/** "Run now" of one routine. */
export type RunNowState = { routine: string; step: "working" } | { routine: string; step: "started"; session?: string; runId?: string } | { routine: string; step: "failed" }

export interface WorkflowsState {
  runs: RunsState
  routines: RoutinesState
  runNow?: RunNowState
}

const back = () => `<p><a href="#/more" data-action="back-more">${escapeHtml(t("workflows.back"))}</a></p>`
const loading = () => `<span class="muted">${escapeHtml(t("state.loading"))}</span>`

const STATUSES = ["running", "done", "failed", "cancelled"] as const

function statusWords(status: string): string {
  return (STATUSES as readonly string[]).includes(status) ? t(`workflows.status.${status}` as StringKey) : status
}

/** The session that ran something, shown as its id: the bridge offers no way to open a session. */
export function sessionText(session: string | undefined): string {
  if (!session) return `<span data-slot="session">${notMeasured()}</span>`
  return `<span data-slot="session">${escapeHtml(t("workflows.run.session"))}: <code>${escapeHtml(session)}</code></span>`
}

function runLine(run: WorkflowRunView): string {
  const when = run.startedAt ? `${formatDate(run.startedAt)} ${formatTime(run.startedAt)}` : ""
  return `<li data-run="${escapeHtml(run.runId)}"><span class="tag" data-status="${escapeHtml(run.status)}">${escapeHtml(statusWords(run.status))}</span> ${escapeHtml(when)} ${sessionText(run.session)}</li>`
}

function runsOf(wf: ManifestWorkflow, runs: RunsState): string {
  if (runs.kind === "loading") return loading()
  if (runs.kind === "error") return notMeasured()
  const mine = runs.runs[wf.id] ?? []
  if (mine.length === 0) return `<p class="muted" data-slot="runs-none">${escapeHtml(t("workflows.runs.none"))}</p>`
  return `<ul data-slot="runs">${mine.map(runLine).join("")}</ul>`
}

function workflowCard(wf: ManifestWorkflow, runs: RunsState): string {
  const steps = wf.steps.map(s => `<li data-step="${escapeHtml(s.id)}"><code>${escapeHtml(s.id)}</code>: ${s.agent ? `<code>${escapeHtml(s.agent)}</code>` : escapeHtml(t("workflows.step.noAgent"))}</li>`).join("")
  return `<article class="as-card" data-workflow="${escapeHtml(wf.id)}"><h4>${escapeHtml(wf.name || wf.id)} <small><code>${escapeHtml(wf.id)}</code></small></h4><p>${escapeHtml(wf.description)}</p><h5>${escapeHtml(t("workflows.steps"))}</h5><ul data-slot="steps">${steps}</ul><h5>${escapeHtml(t("workflows.runs"))}</h5>${runsOf(wf, runs)}</article>`
}

function runNowArea(routine: RoutineView, runNow: RunNowState | undefined): string {
  const mine = runNow?.routine === routine.id ? runNow : undefined
  if (mine?.step === "working") return `<p class="muted" role="status" data-slot="run-now">${escapeHtml(t("workflows.runNow.working"))}</p>`
  const button = routine.ref
    ? `<button type="button" class="btn primary" data-action="run-now" data-routine="${escapeHtml(routine.id)}">${escapeHtml(t("workflows.runNow"))}</button>`
    : ""
  if (mine?.step === "failed") {
    return `<div class="as-issue as-issue--warn" data-slot="run-now" data-state="workflows.runNow.failed.title"><div class="as-copy"><strong>${escapeHtml(t("workflows.runNow.failed.title"))}</strong><small>${escapeHtml(t("workflows.runNow.failed.body"))}</small><div class="as-actions">${button}</div></div></div>`
  }
  if (mine?.step === "started" && !mine.runId) return `${button}<p data-slot="run-now" data-state="no-run">${escapeHtml(t("workflows.runNow.started"))}. ${escapeHtml(t("workflows.runNow.noRun"))}</p>`
  if (mine?.step === "started") return `${button}<p data-slot="run-now">${escapeHtml(t("workflows.runNow.started"))}. ${sessionText(mine.session)}</p>`
  return button
}

function routineCard(routine: RoutineView, runNow: RunNowState | undefined): string {
  const registered = routine.ref !== undefined
  const state = !registered
    ? `<span class="muted" data-slot="registered">${escapeHtml(t("workflows.routine.notRegistered"))}</span>`
    : routine.enabled === undefined
      ? notMeasured()
      : `<span class="tag ${routine.enabled ? "pass" : ""}" data-enabled="${routine.enabled}">${escapeHtml(t(routine.enabled ? "workflows.routine.on" : "workflows.routine.off"))}</span>`
  const schedule = routine.schedule ? `<code>${escapeHtml(routine.schedule)}</code>` : notMeasured()
  return `<article class="as-card" data-routine="${escapeHtml(routine.id)}"><h4><code>${escapeHtml(routine.id)}</code> ${state}</h4><p data-slot="schedule">${escapeHtml(t("workflows.routine.schedule"))}: ${schedule}</p>${runNowArea(routine, runNow)}</article>`
}

function routinesSection(manifest: AppManifest, state: WorkflowsState): string {
  if (manifest.routines.length === 0) return `<p class="muted" data-slot="routines-none">${escapeHtml(t("workflows.routines.none"))}</p>`
  const { routines } = state
  if (routines.kind === "loading") return loading()
  // The host could not be read: the declared routines still show, their state not measured.
  const views: RoutineView[] = routines.kind === "ready" ? routines.routines : manifest.routines.map(r => ({ id: r.id }))
  if (routines.kind === "error") {
    return views.map(r => `<article class="as-card" data-routine="${escapeHtml(r.id)}"><h4><code>${escapeHtml(r.id)}</code> ${notMeasured()}</h4></article>`).join("")
  }
  return views.map(r => routineCard(r, state.runNow)).join("")
}

export function renderWorkflows(manifest: AppManifest, state: WorkflowsState): string {
  const workflows = manifest.workflows.map(wf => workflowCard(wf, state.runs)).join("")
  return `<section class="as-section" data-slot="workflows">${back()}<p class="muted">${escapeHtml(t("workflows.intro"))}</p><h3>${escapeHtml(t("workflows.section.workflows"))}</h3>${workflows}<h3>${escapeHtml(t("workflows.section.routines"))}</h3><div data-slot="routines">${routinesSection(manifest, state)}</div></section>`
}
