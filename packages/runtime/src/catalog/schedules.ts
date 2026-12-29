/**
 * Scheduled half of the capability catalogue: routines (read-only
 * `RoutineRegistrar.inspect()`) and cron jobs (`CronScheduler.list()`), with
 * their mutual links (`label: "routine:<id>"`) and links to workflow
 * definitions (`workflow_run_file` path / routine workflow target resolved by
 * realpath). No job is created, updated or deleted and no file is written.
 */

import { basename, dirname, isAbsolute, resolve } from "node:path"
import type { RoutineInspectEntry, RoutineInspectResult } from "../automation/routine-registrar.js"
import type { CronJob } from "../automation/cron-scheduler.js"
import { cronJobHealth } from "../automation/cron-action.js"
import type { CapabilityItem, CapabilityRelation, CatalogDeps, SchedulesCatalogBlock } from "./types.js"
import { canonicalWorkflowPath, type WorkflowCatalogEntry } from "./workflows.js"
import { redactPaths } from "./redact.js"

export interface ScheduleCatalogResult {
  items: CapabilityItem[]
  block: SchedulesCatalogBlock
}

function clipError(text: string, max = 500): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

function routineErrorId(err: { file: string; error: string }): string | undefined {
  const named = /routine '([^']+)'/.exec(err.error)
  if (named) return named[1]
  if (err.file === "apps" || err.file === "agents") return undefined
  if (!/\.md$/i.test(err.file)) return undefined
  const folder = basename(dirname(err.file))
  return folder.length > 0 && folder !== "." && folder !== ".." && folder !== ".routines" ? folder : undefined
}

function routineTargetSummary(entry: RoutineInspectEntry, full: boolean): Record<string, unknown> {
  const raw = entry.target as Record<string, unknown>
  const call = entry.targetCall
  const path = call?.tool === "workflow_run_file" && typeof call.inputs?.path === "string" ? call.inputs.path : undefined
  if (raw && typeof raw === "object" && "agent" in raw) {
    const agent = (raw as { agent?: unknown }).agent
    const harness =
      agent && typeof agent === "object" && typeof (agent as { harness?: unknown }).harness === "string"
        ? ((agent as { harness: string }).harness)
        : undefined
    return { kind: "agent", ...(harness !== undefined ? { harness } : {}) }
  }
  if (raw && typeof raw === "object" && "workflow" in raw) {
    return { kind: "workflow", ...(full && path !== undefined ? { path } : {}) }
  }
  if (raw && typeof raw === "object" && "tool" in raw) {
    const tool = typeof raw.tool === "string" ? raw.tool : call?.tool
    return { kind: "tool", ...(tool !== undefined ? { tool } : {}) }
  }
  if (raw && typeof raw === "object" && "action" in raw) {
    return { kind: "action", ...(typeof raw.action === "string" ? { action: raw.action } : {}) }
  }
  return { kind: call?.tool ?? "unknown" }
}

function routineState(entry: RoutineInspectEntry): { state: "active" | "paused" | "error"; reason?: string } {
  const sched = entry.schedule as { kind?: unknown } | undefined
  const kind = sched && typeof sched === "object" ? sched.kind : undefined
  // Enablement first: reconcile() skips a disabled/unconsented routine before judging its target or schedule kind.
  if (!entry.effectiveEnabled) {
    const reason =
      entry.consentRevoked ??
      (entry.pausedByFile
        ? "enabled: false in its file"
        : entry.appId !== undefined
          ? "app routine is not switched on"
          : entry.source === "agent"
            ? "agent routine has no consent"
            : "enabled: false in its file")
    return { state: "paused", reason }
  }
  if (entry.appId !== undefined && kind === "event") {
    return { state: "paused", reason: "app routine with an event schedule is not registered yet (cron only)" }
  }
  if (entry.targetError !== undefined) return { state: "error", reason: entry.targetError }
  if (kind !== "cron" && kind !== "event") {
    return {
      state: "error",
      reason: `schedule.kind '${String(kind ?? "unknown")}' is not supported by the runtime registrar`,
    }
  }
  return { state: "active" }
}

function cronActionSummary(job: CronJob): Record<string, unknown> {
  const action = job.action
  if (action.kind === "tool") return { kind: "tool", tool: action.tool }
  if (action.kind === "command") return { kind: "command" }
  if (action.kind === "agent") return { kind: "agent" }
  if (action.kind === "prompt-session") {
    return { kind: "prompt-session", ...(action.agent !== undefined ? { agent: action.agent } : {}) }
  }
  return { kind: String((action as { kind?: unknown }).kind ?? "unknown") }
}

function cronStatus(job: CronJob): { state: "active" | "paused"; reason?: string; healthy?: boolean } {
  if (!job.active) {
    return {
      state: "paused",
      reason: job.pausedReason ?? (job.finished ? "finished" : "inactive"),
      ...(job.lastResult !== undefined ? { healthy: job.lastResult.ok } : {}),
    }
  }
  return {
    state: "active",
    ...(job.lastResult !== undefined ? { healthy: job.lastResult.ok } : {}),
  }
}

export async function buildScheduleCatalog(
  deps: Pick<CatalogDeps, "routineRegistrar" | "cronScheduler" | "workspace" | "full">,
  workflowEntries: readonly WorkflowCatalogEntry[],
  workflowByKey: Map<string, CapabilityItem>,
): Promise<ScheduleCatalogResult> {
  const full = deps.full === true
  let blockError: string | undefined
  const errors: Array<{ id?: string; error: string; path?: string }> = []

  const workflowByPath = new Map<string, WorkflowCatalogEntry>()
  for (const entry of workflowEntries) workflowByPath.set(entry.pathKey, entry)

  // ── routines ─────────────────────────────────────────────────────────
  let inspection: RoutineInspectResult | undefined
  if (deps.routineRegistrar?.inspect === undefined) {
    blockError = "routine registrar not wired"
  } else {
    try {
      inspection = await deps.routineRegistrar.inspect()
    } catch (err) {
      blockError = `routine inspect failed: ${err instanceof Error ? err.message : String(err)}`
    }
  }

  const routineItems: CapabilityItem[] = []
  const routineIdToItem = new Map<string, CapabilityItem>()
  const triggersByWorkflow = new Map<string, Array<{ key: string; paused: boolean }>>()

  for (const entry of inspection?.routines ?? []) {
    const id = entry.id
    const state = routineState(entry)
    const workflowPath = entry.targetCall?.tool === "workflow_run_file" && typeof entry.targetCall.inputs?.path === "string"
      ? canonicalWorkflowPath(entry.targetCall.inputs.path, deps.workspace)
      : undefined
    const targetWorkflowKey = workflowPath !== undefined ? workflowByPath.get(workflowPath)?.itemKey : undefined
    const itemKey = `routine:${encodeURIComponent(id)}`
    const sourceScope = entry.source === "app" ? "app" : "workspace"
    const relations: CapabilityRelation[] = []
    if (targetWorkflowKey !== undefined) relations.push({ type: "targets-workflow", key: targetWorkflowKey })
    const item: CapabilityItem = {
      key: itemKey,
      kind: "routine",
      ref: {
        kind: "routine",
        id,
        ...(entry.owner !== undefined ? { owner: entry.owner } : {}),
        ...(entry.source !== undefined ? { source: entry.source } : {}),
        ...(entry.appId !== undefined ? { appId: entry.appId } : {}),
      },
      name: id,
      description: entry.description,
      ...(entry.version !== undefined ? { version: entry.version } : {}),
      source: {
        scope: sourceScope,
        ...(entry.appId !== undefined ? { ownerId: entry.appId } : {}),
        ...(full ? { path: entry.file } : {}),
        origin: "manifest",
      },
      status: {
        ...state,
        ...(state.reason !== undefined
          ? { reason: clipError(redactPaths(state.reason, full, [deps.workspace, entry.file])) }
          : {}),
      },
      relations,
      details: {
        id,
        ...(entry.owner !== undefined ? { owner: entry.owner } : {}),
        ...(entry.source !== undefined ? { source: entry.source } : {}),
        ...(entry.appId !== undefined ? { appId: entry.appId } : {}),
        effectiveEnabled: entry.effectiveEnabled,
        schedule: entry.schedule,
        ...(typeof (entry.schedule as { kind?: unknown } | undefined)?.kind === "string"
          ? { scheduleKind: (entry.schedule as { kind: string }).kind }
          : {}),
        target: routineTargetSummary(entry, full),
        ...(targetWorkflowKey !== undefined ? { workflowKey: targetWorkflowKey } : {}),
        ...(entry.fingerprint !== undefined ? { fingerprint: entry.fingerprint } : {}),
        ...(full ? { path: entry.file } : {}),
      },
    }
    routineItems.push(item)
    routineIdToItem.set(id, item)
    if (targetWorkflowKey !== undefined) {
      const workflowItem = workflowByKey.get(targetWorkflowKey)
      if (workflowItem) {
        workflowItem.relations.push({ type: "scheduled-by", key: itemKey, label: id })
        triggersByWorkflow.set(targetWorkflowKey, [
          ...(triggersByWorkflow.get(targetWorkflowKey) ?? []),
          { key: itemKey, paused: state.state !== "active" },
        ])
      }
    }
  }

  const seenErrorKeys = new Set<string>()
  for (const err of inspection?.errors ?? []) {
    const id = routineErrorId(err)
    const said = clipError(redactPaths(err.error, full, [deps.workspace, err.file]))
    errors.push({ ...(id !== undefined ? { id } : {}), error: said, ...(full ? { path: err.file } : {}) })
    const isRoutineFile = /\.md$/i.test(err.file)
    if (id === undefined && !isRoutineFile) continue
    const key = `routine:${encodeURIComponent(id ?? `invalid:${basename(dirname(err.file))}`)}`
    if (seenErrorKeys.has(key)) continue
    seenErrorKeys.add(key)
    const item: CapabilityItem = {
      key,
      kind: "routine",
      ref: { kind: "routine", ...(id !== undefined ? { id } : {}), invalid: true },
      name: id ?? basename(dirname(err.file)),
      source: { scope: "workspace", ...(full ? { path: err.file } : {}), origin: "manifest" },
      status: { state: "error", reason: said },
      relations: [],
      details: {
        ...(id !== undefined ? { id } : {}),
        invalid: true,
        error: said,
        ...(full ? { path: err.file } : {}),
      },
    }
    routineItems.push(item)
    if (id !== undefined) routineIdToItem.set(id, item)
  }

  // ── cron jobs ────────────────────────────────────────────────────────
  let jobs: CronJob[] = []
  if (deps.cronScheduler === undefined) {
    blockError = blockError === undefined ? "cron scheduler not wired" : `${blockError}; cron scheduler not wired`
  } else {
    try {
      jobs = deps.cronScheduler.list()
    } catch (err) {
      const msg = `cron scheduler list failed: ${err instanceof Error ? err.message : String(err)}`
      blockError = blockError === undefined ? msg : `${blockError}; ${msg}`
    }
  }

  const cronItems: CapabilityItem[] = []
  for (const job of jobs) {
    const cronKey = `cron:${encodeURIComponent(job.id)}`
    const status = cronStatus(job)
    const relations: CapabilityRelation[] = []
    let targetWorkflowKey: string | undefined
    let workflowPath: string | undefined
    if (job.action.kind === "tool" && job.action.tool === "workflow_run_file") {
      const rawPath = job.action.inputs?.path
      if (typeof rawPath === "string" && rawPath.length > 0) {
        const abs = isAbsolute(rawPath) ? rawPath : resolve(deps.workspace ?? process.cwd(), rawPath)
        workflowPath = canonicalWorkflowPath(abs, deps.workspace)
        targetWorkflowKey = workflowByPath.get(workflowPath)?.itemKey
      }
    }
    if (targetWorkflowKey !== undefined) {
      relations.push({ type: "targets-workflow", key: targetWorkflowKey })
      const workflowItem = workflowByKey.get(targetWorkflowKey)
      if (workflowItem) {
        workflowItem.relations.push({ type: "scheduled-by", key: cronKey, label: job.label ?? job.id })
        triggersByWorkflow.set(targetWorkflowKey, [
          ...(triggersByWorkflow.get(targetWorkflowKey) ?? []),
          { key: cronKey, paused: status.state !== "active" },
        ])
      }
    }
    const routineId = job.label?.startsWith("routine:") ? job.label.slice("routine:".length) : undefined
    const routineItem = routineId !== undefined ? routineIdToItem.get(routineId) : undefined
    const orphan = routineId !== undefined && routineItem === undefined
    if (routineItem) {
      relations.push({ type: "linked-job", key: routineItem.key, label: routineId })
      routineItem.relations.push({ type: "linked-job", key: cronKey, label: job.id })
      if (routineItem.details.jobKey === undefined) {
        routineItem.details.jobKey = cronKey
        routineItem.details.jobId = job.id
        routineItem.details.jobState = status.state
      }
    }
    const item: CapabilityItem = {
      key: cronKey,
      kind: "cron",
      ref: {
        kind: "cron",
        jobId: job.id,
        ...(job.label !== undefined ? { label: job.label } : {}),
      },
      name: job.label ?? job.id,
      source: { scope: "daemon", origin: "cron" },
      status,
      relations,
      details: {
        schedule: job.schedule,
        ...(job.timezone !== undefined ? { timezone: job.timezone } : {}),
        recurring: job.recurring,
        active: job.active,
        ...(job.finished !== undefined ? { finished: job.finished } : {}),
        ...(job.nextRunAt !== undefined ? { nextRunAt: job.nextRunAt } : {}),
        ...(job.lastRunAt !== undefined ? { lastRunAt: job.lastRunAt } : {}),
        ...(job.lastResult !== undefined ? { lastResult: job.lastResult } : {}),
        ...(job.pausedReason !== undefined ? { pausedReason: job.pausedReason } : {}),
        health: cronJobHealth(job),
        action: cronActionSummary(job),
        ...(job.label !== undefined ? { label: job.label } : {}),
        ...(job.ownedBy !== undefined ? { ownedBy: job.ownedBy } : {}),
        ...(job.expiresAt !== undefined ? { expiresAt: job.expiresAt } : {}),
        ...(job.createdBy !== undefined ? { createdBy: job.createdBy } : {}),
        ...(targetWorkflowKey !== undefined ? { workflowKey: targetWorkflowKey } : {}),
        ...(workflowPath !== undefined && targetWorkflowKey === undefined ? { unresolvedWorkflow: true } : {}),
        ...(orphan && routineId !== undefined ? { orphan: true, routineId, warning: `routine '${routineId}' is not declared` } : {}),
        ...(full && workflowPath !== undefined ? { workflowPath } : {}),
      },
    }
    cronItems.push(item)
  }

  // ── workflow status derived from attached triggers ───────────────────
  for (const [workflowKey, triggers] of triggersByWorkflow) {
    const item = workflowByKey.get(workflowKey)
    if (!item || item.status.state === "error") continue
    if (triggers.length > 0 && triggers.every(t => t.paused)) {
      item.status = { state: "paused", reason: "all attached triggers are paused" }
    } else {
      item.status = { state: "active" }
    }
  }

  return {
    items: [...routineItems, ...cronItems],
    block: {
      ...(blockError !== undefined
        ? { error: clipError(redactPaths(blockError, full, [deps.workspace])) }
        : {}),
      ...(errors.length > 0 ? { errors } : {}),
    },
  }
}
