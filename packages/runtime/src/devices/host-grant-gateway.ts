import type { AgentAdapterResolver, CatalogModelsLister } from "../http/http-adapter-types.js"
import type { SessionsRegistry } from "../sessions/contract.js"
import { spawnAgentSession, type SpawnAgentSessionResult } from "../spawn/session-spawn.js"
import type { HostGrantLaunch, HostGrantStartArgs, HostGrantStatus } from "./host-grant.js"

export { readDeviceSpawnAllow } from "../config/config-strict.js"
export { DEVICE_SPAWN_ALLOW_KEY, touchesDeviceSpawnAllow } from "../operator-proof/config-key.js"
export { createHostGrantPolicy, parseHostGrantStatus } from "./host-grant.js"

export interface HostGrantGatewayOptions {
  /** Enables the linked-host device-spawn routes. Defaults to false. */
  deviceSpawnAllow?: boolean
  readDeviceSpawnAllow?: () => Promise<boolean>
  readLocalHostGrantStatus?: (fingerprint: string) => Promise<HostGrantStatus>
}

export interface HostGrantGatewayHandle {
  startGrantedHostSession(args: HostGrantStartArgs, launch: HostGrantLaunch): Promise<SpawnAgentSessionResult>
}

export function deviceSpawnHttpOptions(opts: HostGrantGatewayOptions) {
  return {
    ...(opts.deviceSpawnAllow ? { deviceSpawnAllow: true } : {}),
    ...(opts.readDeviceSpawnAllow ? { readDeviceSpawnAllow: opts.readDeviceSpawnAllow } : {}),
  }
}

export function createHostGrantLauncher(
  registry: SessionsRegistry,
  opts: { resolveAgentAdapter?: AgentAdapterResolver; listCatalogModels?: CatalogModelsLister },
): HostGrantGatewayHandle["startGrantedHostSession"] {
  return async (args, launch) => {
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
