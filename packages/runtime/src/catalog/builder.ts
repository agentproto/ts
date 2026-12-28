/**
 * Single read-only builder for the capabilities catalogue and the legacy
 * capabilities inventory projection. Re-scans on every call (nothing is
 * persisted) and isolates failures per block: one source failing becomes an
 * `error` field on that block while the others still answer.
 */

import { loadConfig as loadConfigReal } from "../config/config.js"
import type { AdapterListEntry } from "../http/http-adapter-types.js"
import { buildDaemonMcpStatus, EMPTY_MCP, readMcpData, type McpData } from "./mcp.js"
import { buildSkillsInventory, EMPTY_SKILLS } from "./skills.js"
import { attachWorkflowRuns, buildWorkflowCatalog, type WorkflowCatalogResult } from "./workflows.js"
import { buildScheduleCatalog, type ScheduleCatalogResult } from "./schedules.js"
import { buildToolsCatalog, type ToolsCatalogResult } from "./tools.js"
import type {
  CapabilitiesInventory,
  CapabilitiesInventoryDeps,
  CapabilityCatalog,
  CapabilityItem,
  CapabilityKind,
  CatalogDeps,
  CapabilitiesInventorySkills,
} from "./types.js"

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

interface InventoryParts {
  adapters: AdapterListEntry[]
  mcpData?: McpData
  mcpError?: string
  skills: CapabilitiesInventorySkills
}

async function readInventoryParts(deps: CapabilitiesInventoryDeps): Promise<InventoryParts> {
  let adapters: AdapterListEntry[] = []
  if (deps.listAgentAdapters) {
    try {
      adapters = await deps.listAgentAdapters()
    } catch {
      adapters = []
    }
  }
  // Both sources run concurrently and isolate their own failure.
  const [mcpResult, skills] = await Promise.all([
    readMcpData(deps, adapters).then(
      mcpData => ({ mcpData }),
      (err: unknown) => ({ mcpError: errorMessage(err) }),
    ),
    buildSkillsInventory(adapters, deps.loadConfig ?? loadConfigReal).then(
      skills => skills,
      (err: unknown): CapabilitiesInventorySkills => ({ ...EMPTY_SKILLS, error: errorMessage(err) }),
    ),
  ])
  return { adapters, ...mcpResult, skills }
}

function inventoryFromParts(parts: InventoryParts): CapabilitiesInventory {
  return {
    mcp: parts.mcpData ? parts.mcpData.inventory : { ...EMPTY_MCP, ...(parts.mcpError ? { error: parts.mcpError } : {}) },
    skills: parts.skills,
  }
}

export async function buildCapabilitiesInventory(deps: CapabilitiesInventoryDeps): Promise<CapabilitiesInventory> {
  return inventoryFromParts(await readInventoryParts(deps))
}

const KINDS: readonly CapabilityKind[] = ["workflow", "routine", "cron", "tool", "driver", "mcp"]

function emptyCounts(): Record<CapabilityKind, number> {
  return Object.fromEntries(KINDS.map(kind => [kind, 0])) as Record<CapabilityKind, number>
}

/** The skills block keeps the inventory shape, but local filesystem paths are
 *  hidden unless the caller asked for `full: true`. */
export const REDACTED_SKILL_PATH = "<hidden>"

export function redactSkillsPaths(skills: CapabilitiesInventorySkills): CapabilitiesInventorySkills {
  return {
    ...skills,
    packs: skills.packs.map(pack => ({ ...pack, path: REDACTED_SKILL_PATH })),
    byHarness: skills.byHarness.map(entry =>
      entry.target ? { ...entry, target: { ...entry.target, dir: REDACTED_SKILL_PATH } } : entry,
    ),
  }
}

export interface CatalogSnapshot {
  catalog: CapabilityCatalog
  inventory: CapabilitiesInventory
}

export async function buildCatalogSnapshot(deps: CatalogDeps = {}): Promise<CatalogSnapshot> {
  const parts = await readInventoryParts(deps)
  const generatedAt = (deps.now ?? (() => new Date()))().toISOString()

  let workflowCatalog: WorkflowCatalogResult = { items: [], entries: [], byKey: new Map() }
  let workflowsError: string | undefined
  try {
    const sources = deps.workflowDefinitionSources ?? { apps: () => deps.appRegistry?.listApps() ?? [] }
    workflowCatalog = buildWorkflowCatalog(sources, deps.full === true)
    if (deps.workflowRunner) {
      try {
        attachWorkflowRuns(workflowCatalog, deps.workflowRunner.list(), deps.workspace, deps.full === true)
      } catch (err) {
        workflowsError = `workflow runs failed: ${errorMessage(err)}`
      }
    }
  } catch (err) {
    workflowsError = errorMessage(err)
  }

  let scheduleResult: ScheduleCatalogResult = { items: [], block: {} }
  try {
    scheduleResult = await buildScheduleCatalog(deps, workflowCatalog.entries, workflowCatalog.byKey)
  } catch (err) {
    scheduleResult = { items: [], block: { error: errorMessage(err) } }
  }

  let toolResult: ToolsCatalogResult = { items: [], block: {} }
  try {
    toolResult = buildToolsCatalog(deps)
  } catch (err) {
    toolResult = { items: [], block: { error: errorMessage(err) } }
  }

  const daemon = await buildDaemonMcpStatus(deps, parts.mcpData?.config, parts.mcpData?.importedCount ?? 0)
  const items = [
    ...workflowCatalog.items,
    ...scheduleResult.items,
    ...toolResult.items,
    ...(parts.mcpData?.items ?? []),
  ].sort((a, b) =>
    a.kind === b.kind ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.kind < b.kind ? -1 : 1,
  )
  const counts = emptyCounts()
  for (const item of items) counts[item.kind]++

  const inventory = inventoryFromParts(parts)
  const catalog: CapabilityCatalog = {
    version: 3,
    generatedAt,
    counts,
    items,
    blocks: {
      workflows: { ...(workflowsError ? { error: workflowsError } : {}) },
      schedules: scheduleResult.block,
      tools: toolResult.block,
      mcp: {
        ...(parts.mcpError ? { error: parts.mcpError } : {}),
        bundles: parts.mcpData?.bundles ?? [],
        daemonMountByHarness: parts.mcpData?.daemonMountByHarness ?? {},
        daemon,
      },
      skills: deps.full === true ? parts.skills : redactSkillsPaths(parts.skills),
    },
  }
  return { catalog, inventory }
}

export async function buildCapabilitiesCatalog(deps: CatalogDeps = {}): Promise<CapabilityCatalog> {
  return (await buildCatalogSnapshot(deps)).catalog
}
