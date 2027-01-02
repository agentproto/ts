import type { HostGrantLaunch } from "../../devices/host-grant.js"
import { recordSpawnRequest } from "../../handoff/spawn-request.js"
import type { PlacementInput } from "../../placement-ladder.js"
import type { SpawnAgentSessionDeps, SpawnAgentSessionInput, SpawnAgentSessionResult } from "../session-spawn.js"
import type { SpawnContext } from "./spawn-context.js"
import type { SessionsRegistry } from "../../sessions/contract.js"

const managedRegistries = new WeakSet<SessionsRegistry>()

/** Refuse child starts from sessions owned by a pairing grant. A registry that
 * is not managed is never read for a grant owner. */
export function manageHostGrantSessions(registry: SessionsRegistry): void {
  managedRegistries.add(registry)
}

export interface HostGrantSpawnOptions {
  /** Host-owned launch context supplied by the pairing policy only. */
  hostGrantLaunch?: HostGrantLaunch
}

export async function spawnWithHostGrantAdmission(
  deps: SpawnAgentSessionDeps,
  input: SpawnAgentSessionInput,
  spawnOnce: (deps: SpawnAgentSessionDeps, input: SpawnAgentSessionInput) => Promise<SpawnAgentSessionResult>,
  spawnWithPlacement: (deps: SpawnAgentSessionDeps, input: SpawnAgentSessionInput, placement: PlacementInput) => Promise<SpawnAgentSessionResult>,
): Promise<SpawnAgentSessionResult> {
  if (managedRegistries.has(deps.registry)) {
    const callers = [
      deps.callerCredentialSessionId,
      deps.callerScope?.ownerSessionId,
      input.callerSessionId,
      input.autoParentSessionId,
      input.parentSessionId,
      input.replaces,
    ]
    if (callers.some(id => id && deps.registry.get(id)?.hostGrantFingerprint)) {
      return { ok: false, code: "delegation_denied", message: "This linked-host session cannot start child sessions." }
    }
  }
  const spawned = input.placement === undefined
    ? await spawnOnce(deps, input)
    : await spawnWithPlacement(deps, input, input.placement)
  return recordSpawnRequest(deps.registry, input, spawned)
}

export function hostGrantAdapterRefusal(ctx: SpawnContext): SpawnAgentSessionResult | undefined {
  if (ctx.deps.hostGrantLaunch && (ctx.cloudResolved || ctx.input.sandbox !== undefined || ctx.input.adapter === "claude-code-cloud")) {
    return { ok: false, code: "delegation_denied", message: "This linked-host session requires a local agent adapter." }
  }
}

export function hostGrantMountRefusal(ctx: SpawnContext): SpawnAgentSessionResult | undefined {
  if (ctx.deps.hostGrantLaunch && ctx.mcpServers?.length) {
    return { ok: false, code: "delegation_denied", message: "This linked-host session does not allow MCP mounts." }
  }
}

export function hostGrantWorktreeRefusal(ctx: SpawnContext, action: string): SpawnAgentSessionResult | undefined {
  if (ctx.deps.hostGrantLaunch && action === "provision") {
    return { ok: false, code: "delegation_denied", message: "This linked-host session requires an existing folder." }
  }
}

export async function recheckHostGrantCwd<T extends { cwd: string }>(ctx: SpawnContext, args: T, launch: HostGrantLaunch): Promise<T> {
  ctx.cwd = await launch.beforeStart(args.cwd)
  return { ...args, cwd: ctx.cwd }
}

export function hostGrantSpawnIdentity(ctx: SpawnContext) {
  const launch = ctx.deps.hostGrantLaunch
  return { ...(launch ? { hostGrantFingerprint: launch.fingerprint } : {}), ...ctx.launchIdentity }
}
