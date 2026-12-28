/**
 * MCP half of the capabilities inventory and catalogue. Read-only, never
 * throws to its caller: a failure in one source is caught by `builder.ts` and
 * reported as an `error` on the `mcp` block alone.
 *
 * Redaction discipline is the same as the original inventory: no upstream MCP
 * `command`, `args`, `env`, `url` or `headers` value ever leaves this module
 * (only the identity/status fields a UI needs, plus secret KEY names). The
 * daemon's own remote tunnel status carries its public URL by design, never
 * its bearer token.
 */

import { loadImportedMcps as loadImportedMcpsReal, secretRefKeys } from "../mcp/imports.js"
import { discoverMcps as discoverMcpsReal } from "../mcp/discovery.js"
import { shouldInjectDaemonSelfMount, slugifyMcpImportName } from "../spawn/session-spawn.js"
import { sameNativeUpstream } from "../mcp/import-resolve.js"
import { loadConfig as loadConfigReal, type AgentprotoConfig } from "../config/config.js"
import { loadBundles as loadBundlesReal, effectiveBundles, danglingImports, type BundlesFile } from "../bundles.js"
import { DEFAULT_MODERN_ERA } from "../mcp/config.js"
import { resolveBundleDefaults } from "../config/spawn-defaults.js"
import { assessDaemonMount, daemonMountStatus, isDaemonMountFor, type McpMountStatus } from "../mcp/session-observer.js"
import type { AdapterListEntry } from "../http/http-adapter-types.js"
import type {
  CapabilitiesInventoryAlsoNative,
  CapabilitiesInventoryDeps,
  CapabilitiesInventoryDiscoveredMcp,
  CapabilitiesInventoryImportedMcp,
  CapabilitiesInventoryMcp,
  CapabilityItem,
  CatalogBundle,
  CatalogDeps,
  DaemonMcpStatus,
  ImportedMcpReach,
} from "./types.js"

export const EMPTY_MCP: CapabilitiesInventoryMcp = {
  imported: [],
  discovered: [],
  daemonMountByHarness: {},
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Reach classification for one installed adapter — pure, derived from
 *  today's self-mount rule plus its declared protocol. */
function classifyDaemonMount(adapter: AdapterListEntry): "default" | "on-request" | "none" {
  if (adapter.protocol !== "acp") return "none"
  return shouldInjectDaemonSelfMount(adapter.slug, undefined) ? "default" : "on-request"
}

/** Per-adapter reach for each import, from the DEFAULT bundles only (same
 *  resolver a spawn uses). Only ACP adapters can take `mcpServers` at all. Pure. */
export function computeImportedReach(
  importIds: readonly string[],
  adapters: readonly AdapterListEntry[],
  config: AgentprotoConfig,
  bundles: BundlesFile,
): Map<string, Record<string, ImportedMcpReach>> {
  const out = new Map<string, Record<string, ImportedMcpReach>>(importIds.map(id => [id, {}]))
  for (const adapter of adapters) {
    const acp = adapter.protocol === "acp"
    const { bundleIds, daemonMount } = resolveBundleDefaults(config.defaults, adapter.slug, {})
    const active = bundles.bundles.filter(b => bundleIds.includes(b.id))
    const indirect =
      acp &&
      (classifyDaemonMount(adapter) === "default" ||
        daemonMount === true ||
        active.some(b => b.includeDaemon === true))
    const wildcard = active.some(b => b.mcpImports === "*")
    const named = new Set(active.flatMap(b => (b.mcpImports === "*" ? [] : b.mcpImports)))
    for (const id of importIds) {
      out.get(id)![adapter.slug] =
        acp && (wildcard || named.has(id)) ? "native" : indirect ? "indirect" : "none"
    }
  }
  return out
}

export interface McpData {
  inventory: CapabilitiesInventoryMcp
  items: CapabilityItem[]
  bundles: CatalogBundle[]
  daemonMountByHarness: Record<string, "default" | "on-request" | "none">
  importedCount: number
  config: AgentprotoConfig
}

export async function readMcpData(deps: CapabilitiesInventoryDeps, adapters: AdapterListEntry[]): Promise<McpData> {
  const [importedConfig, discovered, aliasSummaries, config, bundlesFile] = await Promise.all([
    (deps.loadImportedMcps ?? loadImportedMcpsReal)(),
    (deps.discoverMcps ?? discoverMcpsReal)(),
    deps.mcpProxy ? deps.mcpProxy.listAliases() : Promise.resolve([]),
    (deps.loadConfig ?? loadConfigReal)().catch((): AgentprotoConfig => ({})),
    (deps.loadBundles ?? loadBundlesReal)().catch((): BundlesFile => ({ version: 1, bundles: [] })),
  ])
  const reachById = computeImportedReach(
    importedConfig.imports.map(e => e.id),
    adapters,
    config,
    bundlesFile,
  )

  const importedIds = new Set(importedConfig.imports.map(e => e.id))
  const aliasByImportId = new Map(aliasSummaries.map(a => [a.importId, a]))

  const liveSessions = deps.registry
    ? deps.registry.list().filter(s => s.status === "running" || s.status === "starting")
    : []

  const imported: CapabilitiesInventoryImportedMcp[] = importedConfig.imports.map(entry => {
    const alias = aliasByImportId.get(entry.id)
    const status: CapabilitiesInventoryImportedMcp["status"] = !deps.mcpProxy
      ? "unknown"
      : alias?.status === "connected"
        ? "connected"
        : alias?.status === "error"
          ? "error"
          : "idle"
    const importName = slugifyMcpImportName(entry.alias, entry.id)
    const alsoNative: CapabilitiesInventoryAlsoNative[] = discovered
      .filter(d => d.id !== entry.id && sameNativeUpstream(d, entry.snapshot))
      .map(d => ({
        source: d.source,
        scope: d.scope,
        name: d.name,
        sameName: d.name === importName,
      }))
    const usedBySessions = liveSessions
      .filter(s => (s.mcpServers ?? []).some(m => m.name === entry.alias || m.name === entry.id))
      .map(s => s.id)
    return {
      id: entry.id,
      ...(entry.alias !== entry.snapshot.name ? { alias: entry.alias } : {}),
      name: entry.snapshot.name,
      type: entry.snapshot.type,
      source: entry.snapshot.source,
      status,
      ...(alias?.lastError ? { error: alias.lastError } : {}),
      ...(status === "connected" ? { toolCount: alias?.toolCount ?? 0 } : {}),
      usedBySessions,
      ...(entry.resolve ? { resolve: entry.resolve } : {}),
      ...(alias?.stale ? { stale: alias.stale } : {}),
      ...(secretRefKeys(entry) ? { secretRefKeys: secretRefKeys(entry) } : {}),
      reach: reachById.get(entry.id) ?? {},
      ...(alsoNative.length > 0 ? { alsoNativeIn: alsoNative } : {}),
    }
  })

  const discoveredOut: CapabilitiesInventoryDiscoveredMcp[] = discovered.map(m => ({
    id: m.id,
    source: m.source,
    scope: m.scope,
    name: m.name,
    type: m.type,
    imported: importedIds.has(m.id),
  }))

  const daemonMountByHarness: Record<string, "default" | "on-request" | "none"> = {}
  for (const adapter of adapters) {
    daemonMountByHarness[adapter.slug] = classifyDaemonMount(adapter)
  }

  const inventory: CapabilitiesInventoryMcp = {
    imported,
    discovered: discoveredOut,
    daemonMountByHarness,
  }

  const items: CapabilityItem[] = [
    ...imported.map(entry => importedItem(entry)),
    ...discoveredOut.map(entry => discoveredItem(entry)),
  ]

  const allBundles = effectiveBundles(bundlesFile.bundles, config.defaults?.browser?.proxyImport, importedConfig)
  const bundles: CatalogBundle[] = allBundles.map(bundle => ({
    id: bundle.id,
    label: bundle.label,
    ...(bundle.description !== undefined ? { description: bundle.description } : {}),
    mcpImports: bundle.mcpImports,
    ...(bundle.includeDaemon !== undefined ? { includeDaemon: bundle.includeDaemon } : {}),
    skills: bundle.skills,
    dangling: danglingImports(bundle, importedIds),
  }))

  return {
    inventory,
    items,
    bundles,
    daemonMountByHarness,
    importedCount: imported.length,
    config,
  }
}

function importedItem(entry: CapabilitiesInventoryImportedMcp): CapabilityItem {
  return {
    key: `mcp:imported:${encodeURIComponent(entry.id)}`,
    kind: "mcp",
    ref: { kind: "mcp", source: "imported", id: entry.id },
    name: entry.alias ?? entry.name,
    source: { scope: "user", origin: "mcp-import" },
    status: {
      state: entry.status,
      observed: entry.status !== "unknown",
      ...(entry.error ? { reason: entry.error } : {}),
    },
    relations: entry.usedBySessions.map(sessionId => ({
      type: "used-by-session" as const,
      key: `session:${encodeURIComponent(sessionId)}`,
      label: sessionId,
    })),
    details: { ...entry },
  }
}

function discoveredItem(entry: CapabilitiesInventoryDiscoveredMcp): CapabilityItem {
  const scope =
    entry.source === "workspace" || entry.scope.startsWith("workspace:")
      ? ("workspace" as const)
      : ("user" as const)
  return {
    key: `mcp:discovered:${encodeURIComponent(entry.id)}`,
    kind: "mcp",
    ref: { kind: "mcp", source: "discovered", id: entry.id },
    name: entry.name,
    source: { scope, origin: "mcp-discovery" },
    status: { state: "available", observed: true },
    relations: [],
    details: { ...entry },
  }
}

export async function buildDaemonMcpStatus(
  deps: CatalogDeps,
  config: AgentprotoConfig | undefined,
  importedCount: number,
): Promise<DaemonMcpStatus> {
  let toolCount = 0
  let error: string | undefined
  if (deps.listRegisteredToolIds) {
    try {
      toolCount = (await deps.listRegisteredToolIds()).length
    } catch (err) {
      error = errorMessage(err)
    }
  } else {
    error = "tool registry not wired"
  }

  const modernEra =
    typeof config?.mcp?.modernEra === "boolean" ? config.mcp.modernEra : DEFAULT_MODERN_ERA
  const deferredCfg = config?.defaults?.mcp?.deferredTools
  const deferredTools = deferredCfg !== undefined && deferredCfg !== false

  let remote: DaemonMcpStatus["remote"]
  try {
    const st = deps.remote?.status()
    remote = st
      ? {
          enabled: st.enabled,
          ...(st.provider ? { provider: st.provider } : {}),
          ...(st.publicUrl ? { publicUrl: st.publicUrl } : {}),
          ...(typeof st.exposesGateway === "boolean" ? { exposesGateway: st.exposesGateway } : {}),
          ...(st.lastError ? { lastError: st.lastError } : {}),
        }
      : { enabled: false }
  } catch (err) {
    remote = { enabled: false, lastError: errorMessage(err) }
  }

  const byStatus: Record<McpMountStatus, number> = {
    declared: 0,
    connected: 0,
    listed: 0,
    error: 0,
    "never-contacted": 0,
  }
  const degraded: DaemonMcpStatus["sessions"]["degraded"] = []
  let mounted = 0
  const live = deps.registry
    ? deps.registry.list().filter(s => s.status === "running" || s.status === "starting")
    : []
  for (const session of live) {
    const mount = (session.mcpServers ?? []).find(server => isDaemonMountFor(session.id, server))
    if (!mount) continue
    mounted++
    const obs = deps.mcpObservations?.get(session.id)
    const status = daemonMountStatus(obs, session.turnsCompleted)
    byStatus[status]++
    const assessment = assessDaemonMount(obs)
    const zeroTools = status === "listed" && obs?.toolsList?.ok === true && obs.toolsList.toolCount === 0
    if (status === "error" || status === "never-contacted" || zeroTools) {
      degraded.push({
        sessionId: session.id,
        status,
        ...(assessment ? { reason: assessment.reason } : zeroTools ? { reason: "zero-tools" } : {}),
        ...(assessment?.detail ? { error: assessment.detail } : {}),
      })
    }
  }

  return {
    name: "agentproto",
    ...(deps.version ? { version: deps.version } : {}),
    status: "serving",
    endpoints: {
      local: "/mcp",
      orchestrator: "/mcp/orchestrator",
      ...(importedCount > 0 ? { importedTemplate: "/mcp/imported/<id>" } : {}),
    },
    tools: { count: toolCount },
    config: { modernEra, deferredTools },
    remote,
    sessions: {
      mounted,
      byStatus,
      degraded,
    },
    observation: "in-memory-since-daemon-boot",
    ...(error ? { error } : {}),
  }
}
