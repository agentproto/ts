import { join } from "node:path"
import { existsSync } from "node:fs"
import { stripOwner } from "@agentproto/app"

export const ROLE_ALIAS_DEPRECATION =
  'agent_start: "role" is a deprecated alias of "agent" (pass agent: "<name>"); it behaves the same and will be removed in @agentproto/runtime 6.0.0.'

export interface AgentRefInput {
  agent?: string
  agentId?: string
  agentPath?: string
  role?: string
}

export type AgentRefResult =
  | { ok: true; agentId?: string; agentPath?: string; role?: string }
  | { ok: false; code: "invalid_agent"; message: string }

/** Where a bare `agent` id may resolve a manifest: the spawn cwd first (a
 *  repo-local agent), then the daemon's registered workspaces (the workspace
 *  catalog) in active-first order. Each root is probed for the hand-authored
 *  `.agents/<id>/AGENT.md` and the app-emitted `.agentproto/agents/<id>/AGENT.md`. */
export function agentManifestCandidates(
  agent: string,
  ctx: {
    cwd: string | undefined
    catalogRoots?: readonly string[]
    manifestExists?: (path: string) => boolean
  },
): string[] {
  const id = stripOwner(agent)
  const roots: string[] = []
  for (const root of [ctx.cwd, ...(ctx.catalogRoots ?? [])]) {
    if (root !== undefined && root !== "" && !roots.includes(root)) roots.push(root)
  }
  const exists = ctx.manifestExists ?? existsSync
  const out: string[] = []
  for (const root of roots) {
    for (const path of [
      join(root, ".agents", id, "AGENT.md"),
      join(root, ".agentproto", "agents", id, "AGENT.md"),
    ]) {
      if (!out.includes(path) && exists(path)) out.push(path)
    }
  }
  return out
}

export function resolveAgentRef(
  input: AgentRefInput,
  ctx: {
    cwd: string | undefined
    roleNames: readonly string[]
    catalogRoots?: readonly string[]
    manifestExists?: (path: string) => boolean
  },
): AgentRefResult {
  const agent = input.agent
  if (agent === undefined) {
    return {
      ok: true,
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      ...(input.agentPath !== undefined ? { agentPath: input.agentPath } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
    }
  }
  if (input.agentId !== undefined || input.agentPath !== undefined) {
    return {
      ok: false,
      code: "invalid_agent",
      message: 'agent_start: "agent" replaces "agentId" and "agentPath"; pass only one of them.',
    }
  }
  const ownerPrefixedId = /^@[^/]+\/[^/]+$/.test(agent)
  if (agent.endsWith(".md") || agent.includes("\\") || (agent.includes("/") && !ownerPrefixedId)) {
    return {
      ok: true,
      agentPath: agent,
      ...(input.role !== undefined ? { role: input.role } : {}),
    }
  }
  const candidates = agentManifestCandidates(agent, ctx)
  if (candidates.length > 0) {
    const first = candidates[0]!
    const cwdLocalAgents =
      ctx.cwd !== undefined ? join(ctx.cwd, ".agents", stripOwner(agent), "AGENT.md") : undefined
    return {
      ok: true,
      // Keep the historical `agentId` shape for the canonical cwd-local
      // layout; any other location (`.agentproto/agents` or a registered
      // workspace catalog) is pinned by absolute path.
      ...(first === cwdLocalAgents ? { agentId: agent } : { agentPath: first }),
      ...(input.role !== undefined ? { role: input.role } : {}),
    }
  }
  if (ctx.roleNames.includes(agent)) {
    if (input.role !== undefined && input.role !== agent) {
      return {
        ok: false,
        code: "invalid_agent",
        message: `agent_start: "agent" ("${agent}") and "role" ("${input.role}") name different roles.`,
      }
    }
    return { ok: true, role: agent }
  }
  const known = ctx.roleNames.join(", ")
  const hasRoots = ctx.cwd !== undefined || (ctx.catalogRoots?.length ?? 0) > 0
  const where = hasRoots
    ? "no .agents/<id>/AGENT.md or .agentproto/agents/<id>/AGENT.md under the working directory or registered workspaces"
    : "no working directory"
  return {
    ok: false,
    code: "invalid_agent",
    message: `agent_start: no agent "${agent}": ${where} and no role of that name (known: ${known}).`,
  }
}
