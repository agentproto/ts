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
import { buildWorkflowCatalog } from "./workflows.js"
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
  let mcpData: McpData | undefined
  let mcpError: string | undefined
  try {
    mcpData = await readMcpData(deps, adapters)
  } catch (err) {
    mcpError = errorMessage(err)
  }
  let skills: CapabilitiesInventorySkills
  try {
    skills = await buildSkillsInventory(adapters, deps.loadConfig ?? loadConfigReal)
  } catch (err) {
    skills = { ...EMPTY_SKILLS, error: errorMessage(err) }
  }
  return { adapters, ...(mcpData ? { mcpData } : {}), ...(mcpError ? { mcpError } : {}), skills }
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

export interface CatalogSnapshot {
  catalog: CapabilityCatalog
  inventory: CapabilitiesInventory
}

export async function buildCatalogSnapshot(deps: CatalogDeps = {}): Promise<CatalogSnapshot> {
  const parts = await readInventoryParts(deps)
  const generatedAt = (deps.now ?? (() => new Date()))().toISOString()

  let workflowItems: CapabilityItem[] = []
  let workflowsError: string | undefined
  try {
    const sources = deps.workflowDefinitionSources ?? { apps: () => deps.appRegistry?.listApps() ?? [] }
    workflowItems = buildWorkflowCatalog(sources, deps.full === true)
  } catch (err) {
    workflowsError = errorMessage(err)
  }

  const daemon = await buildDaemonMcpStatus(deps, parts.mcpData?.config, parts.mcpData?.importedCount ?? 0)
  const items = [...workflowItems, ...(parts.mcpData?.items ?? [])].sort((a, b) =>
    a.kind === b.kind ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.kind < b.kind ? -1 : 1,
  )
  const counts = emptyCounts()
  for (const item of items) counts[item.kind]++

  const inventory = inventoryFromParts(parts)
  const catalog: CapabilityCatalog = {
    version: 1,
    generatedAt,
    counts,
    items,
    blocks: {
      workflows: { ...(workflowsError ? { error: workflowsError } : {}) },
      mcp: {
        ...(parts.mcpError ? { error: parts.mcpError } : {}),
        bundles: parts.mcpData?.bundles ?? [],
        daemonMountByHarness: parts.mcpData?.daemonMountByHarness ?? {},
        daemon,
      },
      skills: parts.skills,
    },
  }
  return { catalog, inventory }
}

export async function buildCapabilitiesCatalog(deps: CatalogDeps = {}): Promise<CapabilityCatalog> {
  return (await buildCatalogSnapshot(deps)).catalog
}
