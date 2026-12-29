/**
 * Workflow half of the capability catalogue: the definitions found by the
 * same bounded, read-only scan as `workflow_definition_list` (installed apps,
 * registered workspaces and the daemon home), declared triggers read from
 * their manifests, and the latest runs/error per definition from the
 * WorkflowRunner. No `entry.mjs` is imported and nothing is written or started.
 */

import { readFileSync, realpathSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { parseWorkflowManifest } from "@agentproto/workflow/manifest"
import type { WorkflowDefinition } from "@agentproto/workflow/registry"
import type { WorkflowRun } from "../orchestration/workflow-runner.js"
import { scanDaemonWorkflows, type WorkflowSourcesDeps } from "../workflows/sources.js"
import type { CapabilityItem, CapabilityRelation } from "./types.js"
import { redactPaths } from "./redact.js"

export interface WorkflowCatalogEntry {
  itemKey: string
  path: string
  pathKey: string
  id: string
  scope: WorkflowDefinition["scope"]
  owner?: string
  status: "ok" | "error"
}

export interface WorkflowCatalogResult {
  items: CapabilityItem[]
  entries: WorkflowCatalogEntry[]
  byKey: Map<string, CapabilityItem>
}

export function canonicalWorkflowPath(path: string, workspace?: string): string {
  const abs = isAbsolute(path) ? path : resolve(workspace ?? process.cwd(), path)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

function triggerId(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw.length > 0 ? raw : undefined
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>
    for (const key of ["id", "name", "on", "cron", "every", "ref", "file"]) {
      if (typeof obj[key] === "string" && (obj[key] as string).length > 0) return obj[key] as string
    }
  }
  return undefined
}

function declaredTriggers(
  def: WorkflowDefinition,
): { relations: CapabilityRelation[]; details: Record<string, unknown> } {
  if (def.status !== "ok") return { relations: [], details: {} }
  try {
    const manifest = parseWorkflowManifest(readFileSync(def.path, "utf8"))
    const routines = Array.isArray(manifest.frontmatter.routines) ? manifest.frontmatter.routines : []
    const triggers = Array.isArray(manifest.frontmatter.triggers) ? manifest.frontmatter.triggers : []
    const declared: Array<{ kind: "routine" | "trigger"; id?: string; status: "unwired" }> = [
      ...routines.map(raw => ({ kind: "routine" as const, ...(triggerId(raw) !== undefined ? { id: triggerId(raw) } : {}), status: "unwired" as const })),
      ...triggers.map(raw => ({ kind: "trigger" as const, ...(triggerId(raw) !== undefined ? { id: triggerId(raw) } : {}), status: "unwired" as const })),
    ]
    if (declared.length === 0) return { relations: [], details: {} }
    const relations: CapabilityRelation[] = declared.map(entry => ({
      type: "declared-trigger",
      label: entry.id ?? entry.kind,
    }))
    return { relations, details: { declaredTriggers: declared } }
  } catch {
    return { relations: [], details: {} }
  }
}

function workflowItem(def: WorkflowDefinition, full: boolean): { item: CapabilityItem; entry: WorkflowCatalogEntry } {
  const refKey = def.ref ?? `${def.scope}:${def.owner ?? ""}:${def.id}`
  const itemKey = `workflow:${encodeURIComponent(refKey)}`
  const scope = def.scope === "app" ? "app" : def.scope === "workspace" ? "workspace" : "daemon"
  const fullPath = full ? { path: def.path } : {}
  const declared = declaredTriggers(def)
  const status =
    def.status === "ok"
      ? { state: "active" }
      : { state: "error", ...(def.error !== undefined ? { reason: def.error } : {}) }
  const item: CapabilityItem = {
    key: itemKey,
    kind: "workflow",
    ref: {
      kind: "workflow",
      id: def.id,
      scope: def.scope,
      ...(def.ref !== undefined ? { ref: def.ref } : {}),
      ...(def.owner !== undefined ? { owner: def.owner } : {}),
      addressable: def.addressable,
    },
    name: def.name ?? def.id,
    ...(def.description !== undefined ? { description: def.description } : {}),
    ...(def.version !== undefined ? { version: def.version } : {}),
    source: {
      scope,
      ...(def.owner !== undefined ? { ownerId: def.owner } : {}),
      ...fullPath,
      origin: "manifest",
    },
    status,
    relations: declared.relations,
    details: {
      id: def.id,
      ...(def.ref !== undefined ? { ref: def.ref } : {}),
      scope: def.scope,
      ...(def.owner !== undefined ? { owner: def.owner } : {}),
      addressable: def.addressable,
      runtimeChecked: false,
      ...(def.shadowed.length > 0 ? { shadowed: def.shadowed.map(s => s.ref) } : {}),
      ...declared.details,
      ...fullPath,
    },
  }
  return {
    item,
    entry: {
      itemKey,
      path: def.path,
      pathKey: canonicalWorkflowPath(def.path),
      id: def.id,
      scope: def.scope,
      ...(def.owner !== undefined ? { owner: def.owner } : {}),
      status: def.status,
    },
  }
}

export function buildWorkflowCatalog(sources: WorkflowSourcesDeps, full: boolean): WorkflowCatalogResult {
  const registry = scanDaemonWorkflows(sources)
  const items: CapabilityItem[] = []
  const entries: WorkflowCatalogEntry[] = []
  const byKey = new Map<string, CapabilityItem>()
  for (const definition of registry.definitions) {
    const { item, entry } = workflowItem(definition, full)
    items.push(item)
    entries.push(entry)
    byKey.set(item.key, item)
  }
  return { items, entries, byKey }
}

function clipError(text: string, max = 500): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

interface RunSummary {
  runId: string
  workflowId: string
  status: string
  startedAt: string
  endedAt?: string
  error?: string
}

function runSummary(run: WorkflowRun, full: boolean, workspace?: string): RunSummary {
  return {
    runId: run.runId,
    workflowId: run.workflowId,
    status: run.status,
    startedAt: run.startedAt,
    ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
    ...(run.error !== undefined
      ? { error: clipError(redactPaths(run.error, full, [workspace])) }
      : {}),
  }
}

const SCOPE_RANK: Record<WorkflowCatalogEntry["scope"], number> = { workspace: 0, app: 1, created: 2 }

/** Attach recent runs and the latest error to the single matching workflow item. */
export function attachWorkflowRuns(
  workflow: WorkflowCatalogResult,
  runs: readonly WorkflowRun[],
  workspace?: string,
  full = false,
): void {
  if (runs.length === 0) return
  const byPath = new Map<string, WorkflowCatalogEntry>()
  const byId = new Map<string, WorkflowCatalogEntry[]>()
  for (const entry of workflow.entries) {
    if (!byPath.has(entry.pathKey)) byPath.set(entry.pathKey, entry)
    byId.set(entry.id, [...(byId.get(entry.id) ?? []), entry])
  }
  const matchedRuns = new Map<string, WorkflowRun[]>()
  for (const run of runs) {
    let matched: WorkflowCatalogEntry | undefined
    if (typeof run.path === "string" && run.path.length > 0) {
      matched = byPath.get(canonicalWorkflowPath(run.path, workspace))
    }
    if (matched === undefined) {
      const candidates = byId.get(run.workflowId) ?? []
      if (run.appId !== undefined) {
        matched = candidates.find(e => e.scope === "app" && e.owner === run.appId)
      } else if (candidates.length === 1) {
        matched = candidates[0]
      } else if (candidates.length > 1) {
        const best = Math.min(...candidates.map(e => SCOPE_RANK[e.scope]))
        const top = candidates.filter(e => SCOPE_RANK[e.scope] === best)
        if (top.length === 1) matched = top[0]
      }
    }
    if (matched !== undefined) {
      matchedRuns.set(matched.itemKey, [...(matchedRuns.get(matched.itemKey) ?? []), run])
    }
  }
  for (const [itemKey, list] of matchedRuns) {
    const item = workflow.byKey.get(itemKey)
    if (!item) continue
    const sorted = [...list].sort(
      (a, b) => b.startedAt.localeCompare(a.startedAt) || b.runId.localeCompare(a.runId),
    )
    const summaries = sorted.map(run => runSummary(run, full, workspace))
    const lastFailed = summaries.find(summary => summary.error !== undefined)
    item.details.recentRuns = summaries.slice(0, 5)
    item.details.lastRun = summaries[0]
    if (lastFailed) {
      item.details.lastError = {
        runId: lastFailed.runId,
        status: lastFailed.status,
        at: lastFailed.endedAt ?? lastFailed.startedAt,
        error: lastFailed.error,
      }
    }
  }
}
