/**
 * `session_capabilities` MCP tool / `GET /sessions/:id/capabilities` HTTP
 * route — one read that tells a UI everything a session can do and has
 * attached: harness slash commands, modes/posture, model/effort, MCP
 * servers, skills, permission hold. Today these are scattered (some only in
 * the agent-tools `full: true` descriptor projection, skills not stored at
 * all) — this module is the single place both surfaces build their
 * (identical) JSON body from, so they can never drift apart.
 *
 * The shape below is a FROZEN contract (see
 * `.plans/session-chat-harness-surfaces/PLAN-A-daemon-capabilities.md`): a
 * parallel session-chat UI build codes against these exact field names.
 */

import type { HookCapabilityView } from "@agentproto/provider-kit"
import type { SessionDescriptor } from "./sessions/types.js"
import { CANONICAL_POSTURES, postureEnforcement, type PostureEnforcement } from "./canonical-posture.js"
import type { CanonicalPosture } from "./config/session-config.js"
import { deriveInterception, type DerivedInterception } from "./action-hooks/interception.js"
import { conversationTerminalSlugFor } from "./conversations/conversation-store.js"
import { redactOrchestratorScopeRef } from "./orchestration/orchestrator-scope-ref.js"
import {
  daemonMountStatus,
  isDaemonMountFor,
  type McpMountStatus,
  type McpObservedTool,
  type McpSessionObservation,
} from "./mcp/session-observer.js"

export type SessionArm = "acp" | "print" | "pty" | "other"

export interface SessionCapabilityCommand {
  name: string
  description?: string
  hint?: string
}

export interface SessionCapabilityMode {
  id: string
  name: string
  description?: string
}

export interface SessionCapabilityMcpServer {
  name: string
  transport: string
  ref?: string
  /**
   * What the daemon knows about the server actually being loaded. Only the
   * daemon's own `/mcp` mount is observable (its handshake passes through the
   * daemon); every other server (imported natives, user-configured) is
   * `"declared"` until a harness reports better. Optional for older readers.
   */
  status?: McpMountStatus
  /** Daemon mount only: tools in the latest `tools/list` the harness made. */
  toolCount?: number
  /** Daemon mount only: that `tools/list` projection (deferred or not). */
  tools?: McpObservedTool[]
  /** Daemon mount only: `true` when the list was the lazy projection
   *  (only always-on tools + `tool_search`). */
  deferred?: boolean
  /** Daemon mount only: era the harness negotiated (`initialize` answer, else
   *  the `mcp-protocol-version` header it sent). */
  protocolVersion?: string
  /** Daemon mount only: last time the harness hit the mount (ISO). */
  lastSeenAt?: string
  /** Daemon mount only: JSON-RPC/HTTP error of the failing call. */
  error?: string
}

export interface SessionCapabilities {
  sessionId: string
  adapter: string
  arm: SessionArm
  model?: string
  effort?: string
  posture?: SessionDescriptor["posture"]
  availableModes: SessionCapabilityMode[]
  currentModeId?: string
  canonicalPostures: readonly CanonicalPosture[]
  /**
   * How the session's current `posture` is enforced — `native` (advertised
   * mode), `spawn-config` (the adapter's isolated config, e.g. opencode
   * `bypass`), `prompt-advisory` (preamble only), `none`, `unavailable`. Absent
   * when no posture is set. Optional for older readers.
   */
  postureEnforcement?: PostureEnforcement
  /** Per canonical posture, how picking it on this session would be enforced
   *  — lets a picker label advisory-only rows honestly. Optional for older
   *  readers. */
  canonicalPostureEnforcement?: Readonly<Record<CanonicalPosture, PostureEnforcement>>
  commands: SessionCapabilityCommand[]
  commandsSupported: boolean
  mcpServers: SessionCapabilityMcpServer[]
  skills: string[]
  skillsApplied: boolean
  permissionHold: boolean
  /**
   * Native hook callbacks this session's harness declares (AIP-71).
   * Present only when non-empty; metadata only, no handler is installed.
   * Ownership (harness vs host) is resolved elsewhere.
   */
  hooks?: { native: readonly HookCapabilityView[] }
  /**
   * Whether the daemon can block before execution or only observe, derived
   * from the session arm, `permissionHold` and the declared native hooks;
   * never declared. A DECLARED capability, not an installed one: a native
   * hook entry with `can_block: true` and `async: true` reports
   * `permission-gate` but blocks only when projected in the synchronous form.
   * Metadata only. Present for agent-cli sessions only. Optional for older
   * readers.
   */
  interception?: DerivedInterception
  pendingPermissions: number
}

/**
 * Adapters whose AIP-45 manifest declares a `skills` spawn option — see
 * `normalizeSkillsOption` in spawn-defaults.ts. Every other adapter
 * (claude-code, which auto-discovers skills from `~/.claude/skills`) still
 * gets `SessionDescriptor.skills` recorded for display, but never reads it
 * back. A fixed allowlist rather than a live manifest lookup: this module is
 * shared by the MCP tool and the HTTP route, neither of which has an adapter
 * catalog wired in every deployment.
 */
const SKILLS_APPLYING_ADAPTERS = new Set(["hermes"])

/**
 * Classify a session's live protocol arm — the same distinction the ACP vs
 * print vs proprietary protocol arms make inside `@agentproto/driver-agent-cli`,
 * surfaced here from the one signal the runtime already tracks:
 * `desc.capabilities.commandsSupported` (stamped by `stampCapabilities` in
 * sessions.ts from `AgentSessionLike.steer` presence — only the ACP arm ever
 * wires that method on). `"pty"` for a raw terminal, `"other"` for anything
 * else (command/browser one-shots). Never derived from whether
 * `availableCommands`/`availableModes` currently hold anything — a live ACP
 * session that hasn't reported either yet is still `"acp"`.
 */
export function sessionArm(desc: Pick<SessionDescriptor, "kind" | "capabilities">): SessionArm {
  if (desc.kind === "terminal") return "pty"
  if (desc.kind === "agent-cli") {
    return desc.capabilities?.commandsSupported === true ? "acp" : "print"
  }
  return "other"
}

/**
 * Build the `SessionCapabilities` body for one session. Never throws for a
 * well-formed descriptor — an unknown/out-of-scope session is the caller's
 * job to reject before this is called (same lookup + subtree-scoping
 * convention as `session_context_status`).
 */
export function buildSessionCapabilities(
  desc: SessionDescriptor,
  pendingPermissions: number,
  mcpObservation?: McpSessionObservation,
): SessionCapabilities {
  const modes = desc.availableModes ?? []
  const spawnEnforced = desc.spawnEnforcedPostures ?? []
  return {
    sessionId: desc.id,
    adapter: desc.adapterSlug ?? conversationTerminalSlugFor(desc) ?? "unknown",
    arm: sessionArm(desc),
    ...(desc.model ? { model: desc.model } : {}),
    ...(desc.effort ? { effort: desc.effort } : {}),
    ...(desc.posture !== undefined ? { posture: desc.posture } : {}),
    availableModes: (desc.availableModes ?? []).map(m => ({
      id: m.id,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
    })),
    canonicalPostures: CANONICAL_POSTURES,
    ...(desc.posture !== undefined
      ? { postureEnforcement: postureEnforcement(desc.posture, modes, spawnEnforced) }
      : {}),
    canonicalPostureEnforcement: Object.fromEntries(
      CANONICAL_POSTURES.map(p => [p, postureEnforcement(p, modes, spawnEnforced)]),
    ) as Record<CanonicalPosture, PostureEnforcement>,
    commands: (desc.availableCommands ?? []).map(c => ({
      name: c.name,
      ...(c.description ? { description: c.description } : {}),
      ...(c.input?.hint ? { hint: c.input.hint } : {}),
    })),
    commandsSupported: desc.capabilities?.commandsSupported === true,
    mcpServers: (desc.mcpServers ?? []).map(s => ({
      name: s.name,
      transport: s.transport,
      ...(s.ref ? { ref: redactOrchestratorScopeRef(s.ref) } : {}),
      ...(isDaemonMountFor(desc.id, s)
        ? daemonMountFields(mcpObservation, desc.turnsCompleted)
        : { status: "declared" as const }),
    })),
    skills: desc.skills ?? [],
    skillsApplied: desc.adapterSlug !== undefined && SKILLS_APPLYING_ADAPTERS.has(desc.adapterSlug),
    permissionHold: desc.permissionHold === true,
    pendingPermissions,
    ...(desc.nativeHooks !== undefined && desc.nativeHooks.length > 0
      ? { hooks: { native: desc.nativeHooks } }
      : {}),
    ...(desc.kind === "agent-cli"
      ? {
          interception: deriveInterception({
            arm: sessionArm(desc),
            permissionHold: desc.permissionHold === true,
            hooks: desc.nativeHooks,
          }),
        }
      : {}),
  }
}

function daemonMountFields(
  obs: McpSessionObservation | undefined,
  turnsCompleted: number | undefined,
): Partial<SessionCapabilityMcpServer> {
  const status = daemonMountStatus(obs, turnsCompleted)
  const tl = obs?.toolsList
  // Once `tools/list` has succeeded, the mount is healthy regardless of any
  // earlier handshake hiccup (e.g. a `server/discover` probe) — don't keep
  // surfacing a stale error after the harness has moved past it.
  const failing = tl ? (tl.ok ? undefined : tl) : [obs?.initialize, obs?.discover].find(c => c && !c.ok)
  const error = failing?.error ?? (obs?.httpError ? `HTTP ${obs.httpError.status}` : undefined)
  const protocolVersion = tl?.protocolVersion ?? obs?.initialize?.protocolVersion ?? obs?.discover?.protocolVersion
  return {
    status,
    ...(tl?.ok ? { toolCount: tl.toolCount, tools: tl.tools, deferred: tl.deferred } : {}),
    ...(protocolVersion ? { protocolVersion } : {}),
    ...(obs ? { lastSeenAt: obs.lastSeenAt } : {}),
    ...(error ? { error } : {}),
  }
}
