/**
 * Shapes for the capabilities inventory (`capabilities_inventory`) and the
 * richer capability catalogue (`capabilities_catalog`). Both are read-only
 * projections of the daemon's live sources (MCP imports, discovered servers,
 * bundles, workflow definitions, skills and the in-memory MCP observation
 * store). Nothing here is persisted.
 */

import type { AgentAdapterLister, AdapterListEntry } from "../http/http-adapter-types.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { McpProxyRegistry } from "../mcp/proxy.js"
import type { ImportedMcpsConfig } from "../mcp/imports.js"
import type { DiscoveredMcp } from "../mcp/discovery.js"
import type { AgentprotoConfig } from "../config/config.js"
import type { BundlesFile } from "../bundles.js"
import type { McpObservationStore, McpMountStatus } from "../mcp/session-observer.js"
import type { AppRegistry } from "../apps/registry.js"
import type { RemoteController } from "../remote-controller.js"
import type { WorkflowSourcesDeps } from "../workflows/sources.js"
import type { RoutineRegistrar } from "../automation/routine-registrar.js"
import type { CronScheduler } from "../automation/cron-scheduler.js"
import type { WorkflowRunner } from "../orchestration/workflow-runner.js"

// ── capabilities_inventory (shape frozen: both MCP tool and HTTP route) ──

/** How a harness reaches one imported MCP by default. */
export type ImportedMcpReach = "native" | "indirect" | "none"

export interface CapabilitiesInventoryImportedMcp {
  id: string
  alias?: string
  name: string
  type: string
  source: string
  status: "connected" | "idle" | "error" | "unknown"
  error?: string
  /** Only present when `status === "connected"` — never connects just to count. */
  toolCount?: number
  usedBySessions: string[]
  resolve?: "live" | "snapshot"
  stale?: { reason: string }
  secretRefKeys?: { headers?: string[]; env?: string[] }
  reach: Record<string, ImportedMcpReach>
  alsoNativeIn?: CapabilitiesInventoryAlsoNative[]
}

export interface CapabilitiesInventoryAlsoNative {
  source: string
  scope: string
  name: string
  sameName: boolean
}

export interface CapabilitiesInventoryDiscoveredMcp {
  id: string
  source: string
  scope: string
  name: string
  type: string
  imported: boolean
}

export interface CapabilitiesInventoryMcp {
  imported: CapabilitiesInventoryImportedMcp[]
  discovered: CapabilitiesInventoryDiscoveredMcp[]
  daemonMountByHarness: Record<string, "default" | "on-request" | "none">
  error?: string
}

export interface SkillPackInventoryEntry {
  name: string
  version?: string
  path: string
  skills: string[]
}

export interface SkillsByHarnessEntry {
  adapter: string
  target?: { format: string; dir: string; unit?: string }
  installed: string[]
  native: string[]
  spawnOption: boolean
}

export interface CapabilitiesInventorySkills {
  packs: SkillPackInventoryEntry[]
  byHarness: SkillsByHarnessEntry[]
  defaults: { global: string[]; byAdapter: Record<string, string[]> }
  error?: string
}

export interface CapabilitiesInventory {
  mcp: CapabilitiesInventoryMcp
  skills: CapabilitiesInventorySkills
}

export interface CapabilitiesInventoryDeps {
  registry?: SessionsRegistry
  listAgentAdapters?: AgentAdapterLister
  mcpProxy?: McpProxyRegistry
  /** Test seam — defaults to the real `loadImportedMcps`. */
  loadImportedMcps?: () => Promise<ImportedMcpsConfig>
  /** Test seam — defaults to the real `discoverMcps`. */
  discoverMcps?: () => Promise<DiscoveredMcp[]>
  /** Test seam — defaults to the real `loadConfig`. */
  loadConfig?: () => Promise<AgentprotoConfig>
  /** Test seam — defaults to the real `loadBundles`. */
  loadBundles?: () => Promise<BundlesFile>
}

// ── capabilities_catalog ────────────────────────────────────────────────

export type CapabilityKind = "workflow" | "routine" | "cron" | "tool" | "driver" | "mcp"

export interface CapabilityRelation {
  type:
    | "scheduled-by"
    | "targets-workflow"
    | "declared-trigger"
    | "implemented-by"
    | "implements"
    | "used-by-session"
    | "in-bundle"
    | "linked-job"
  key?: string
  label?: string
}

export interface CapabilityItemSource {
  scope: "app" | "workspace" | "daemon" | "user"
  ownerId?: string
  /** Only present with `full: true` (local tools); never a default field. */
  path?: string
  origin: "manifest" | "cron" | "mcp-import" | "mcp-discovery" | "driver-index"
}

export interface CapabilityItemStatus {
  state: string
  healthy?: boolean | null
  observed?: boolean
  reason?: string
}

export interface CapabilityItem {
  /** Opaque URL-safe key (no `/`), stable across moves when a logical ref exists. */
  key: string
  kind: CapabilityKind
  ref: Record<string, unknown> & { kind: CapabilityKind }
  name: string
  description?: string
  version?: string
  source: CapabilityItemSource
  status: CapabilityItemStatus
  relations: CapabilityRelation[]
  details: Record<string, unknown>
}

export interface CatalogBundle {
  id: string
  label: string
  description?: string
  mcpImports: string[] | "*"
  includeDaemon?: boolean
  skills: string[]
  dangling: string[]
}

export interface DaemonMcpStatus {
  name: string
  version?: string
  status: "serving"
  endpoints: { local: "/mcp"; orchestrator?: "/mcp/orchestrator"; importedTemplate?: "/mcp/imported/<id>" }
  tools: { count: number }
  config: { modernEra: boolean; deferredTools?: boolean }
  remote: { enabled: boolean; provider?: string; publicUrl?: string; exposesGateway?: boolean; lastError?: string }
  sessions: {
    mounted: number
    byStatus: Record<McpMountStatus, number>
    degraded: Array<{ sessionId: string; status: McpMountStatus; reason?: string; error?: string }>
  }
  observation: "in-memory-since-daemon-boot"
  error?: string
}

export interface McpCatalogBlock {
  error?: string
  bundles: CatalogBundle[]
  daemonMountByHarness: Record<string, "default" | "on-request" | "none">
  daemon: DaemonMcpStatus
}

export interface WorkflowCatalogBlock {
  error?: string
}

export interface SchedulesCatalogBlock {
  error?: string
  errors?: Array<{ id?: string; error: string; path?: string }>
}

export interface ToolsCatalogBlock {
  error?: string
  errors?: Array<{ tool?: string; error: string; path?: string }>
}

export interface CapabilityCatalog {
  version: 3
  generatedAt: string
  counts: Record<CapabilityKind, number>
  items: CapabilityItem[]
  blocks: {
    workflows: WorkflowCatalogBlock
    schedules: SchedulesCatalogBlock
    tools: ToolsCatalogBlock
    mcp: McpCatalogBlock
    skills: CapabilitiesInventorySkills
  }
}

export interface CatalogDeps extends CapabilitiesInventoryDeps {
  mcpObservations?: McpObservationStore
  listRegisteredToolIds?: () => Promise<string[]>
  appRegistry?: Pick<AppRegistry, "listApps">
  remote?: Pick<RemoteController, "status">
  routineRegistrar?: Pick<RoutineRegistrar, "inspect">
  cronScheduler?: Pick<CronScheduler, "list">
  workflowRunner?: Pick<WorkflowRunner, "list">
  /** Overrides the workflow definition sources (default: installed apps + the daemon's workspaces/home). */
  workflowDefinitionSources?: WorkflowSourcesDeps
  workspace?: string
  version?: string
  /** Include absolute paths (local tools only; default false). */
  full?: boolean
  /** Test seam for `generatedAt`. */
  now?: () => Date
}

export type { AdapterListEntry }
