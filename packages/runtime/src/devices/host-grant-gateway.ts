import type { AgentAdapterResolver, CatalogModelsLister } from "../http/http-adapter-types.js"
import type { SessionsRegistry } from "../sessions/contract.js"
import { manageHostGrantSessions } from "../spawn/session-spawn/host-grant.js"
import { spawnAgentSession, type SpawnAgentSessionResult } from "../spawn/session-spawn.js"
import type { HostGrantLaunch, HostGrantStartArgs, HostGrantStatus } from "./host-grant.js"

export { createHostGrantPolicy, parseHostGrantStatus } from "./host-grant.js"

export interface HostGrantGatewayOptions {
  /** Mirrors `config.features.deviceSpawnAllow` (DEVICES-PLAN PR-D). Default
   *  false. Passed straight through to `startHttpServer`'s
   *  `deviceSpawnAllow`, which gates `/device-spawn/*` — this daemon acting
   *  as the RECEIVING end of an `agent_start({ sandbox: "device:<name>" })`
   *  spawn driven from a paired controller. */
  deviceSpawnAllow?: boolean
  /** Enforce per-pairing grants on sessions. Off by default: no session is
   *  then looked up for a grant owner. */
  hostGrantsEnabled?: boolean
  readLocalHostGrantStatus?: (fingerprint: string) => Promise<HostGrantStatus>
}

export interface HostGrantGatewayHandle {
  startGrantedHostSession(args: HostGrantStartArgs, launch: HostGrantLaunch): Promise<SpawnAgentSessionResult>
}

export function createHostGrantLauncher(
  registry: SessionsRegistry,
  opts: { hostGrantsEnabled?: boolean; resolveAgentAdapter?: AgentAdapterResolver; listCatalogModels?: CatalogModelsLister },
): HostGrantGatewayHandle["startGrantedHostSession"] {
  if (opts.hostGrantsEnabled) manageHostGrantSessions(registry)
  return async (args, launch) => {
    if (!opts.hostGrantsEnabled) return { ok: false, code: "delegation_denied", message: "Linked-host permissions are not enabled." }
    if (!opts.resolveAgentAdapter) return { ok: false, code: "agent_spawn_failed", message: "No agent adapter is configured." }
    const { adapter, cwd, label, model, effort, route, posture } = args
    return spawnAgentSession({
      registry,
      resolveAgentAdapter: opts.resolveAgentAdapter,
      hostGrantLaunch: launch,
      ...(opts.listCatalogModels ? { listCatalogModels: opts.listCatalogModels } : {}),
    }, {
      adapter, cwd, worktree: false, browser: false, orchestrator: false, mcpServers: [], role: "executor",
      anonymousCaller: true,
      ...(label !== undefined ? { label } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(route !== undefined ? { route } : {}),
      ...(posture !== undefined ? { posture } : {}),
    })
  }
}
