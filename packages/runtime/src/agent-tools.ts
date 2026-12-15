/**
 * MCP tools that expose agent-CLI lifecycle operations to clients.
 * Extracted from session-tools.ts as the "agent family" module.
 *
 * Lets a remote operator spawn and drive agent CLIs on the user's
 * machine through the same MCP connection they already use for fs/exec.
 *
 * Tools:
 *   agent_start   spawn a long-running agent (claude / hermes / …)
 *   agent_prompt  send a follow-up turn to a live session
 *   agent_output  tail the ring buffer
 *   agent_kill    SIGTERM the session
 *   agent_interrupt   cancel the in-flight turn, leave the session alive
 *   agent_set_model   switch a live session's model without restarting
 *   agent_set_effort  switch a live session's reasoning/compute budget
 *   agent_set_posture switch a live session's posture (native mode)
 *   agent_export  export a clean transcript
 *   agent_sessions_list   browse alive + recent agent sessions
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { AcpMcpServer } from "@agentproto/acp"
import { catchErrors, pageParamsShape, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { SessionRetiredError, retiredErrorWire, type SessionsRegistry, type SessionDescriptor } from "./sessions/contract.js"; import { provisioningView } from "./sessions/worktree-preparation.js"
import {
  exportAgentSession,
  type ExportAgentSessionInput,
  type ExportAgentSessionResult,
} from "./transcripts/transcript-export.js"
import type {
  AgentAdapterResolver,
  AgentAdapterLister,
  AgentAdapterInstaller,
  CatalogModelsLister,
  AdapterCapabilitiesLister,
  AdapterListEntry,
  AdapterModelRow,
} from "./http/http-adapter-types.js"
import { agentStartInputShape, mcpBool } from "./spawn/agent-start-schema.js"
import { ROLE_ALIAS_DEPRECATION } from "./agent-ref.js"
import { adapterDeprecation, conflictingHarnessAlias, patchListResult, resolveHarnessAlias } from "./harness-alias.js"
import { CLOUD_ADAPTER_PLACEHOLDER } from "@agentproto/cloud-agent"
import { stopOutcomeSchema } from "./lifecycle/outcome-detail-schema.js"
import { parseStopOutcome } from "./lifecycle/outcome.js"
import { statsDetailOf, statsParamSchema, withSessionStats } from "./host/process-stats.js"
import {
  checkOperatorLabelStamp,
  checkPromptPolicyEditor,
  effectiveCallerSessionId,
  ownerGateError,
  promptCallerLabel,
} from "./sessions/owner.js"
import { checkDrive } from "./permissions/drive-gate.js"
import { isRetired } from "./automation/session-retirement.js"
import {
  checkSuccessorDeclaration,
  findLiveLabelHolder,
  reserveOperatorLabel,
  handoverLineage,
  isLiveSession,
  resolveLiveParent,
  type LineageHandoverOutcome,
} from "./orchestration/lineage-handover.js"
import { promptInputSchema } from "./spawn/field-schemas.js"
import { opaqueSchema } from "./tools/tool-schema-opaque.js"
import type { OrchestratorScope } from "./orchestration/orchestrator-gateway.js"
import type { AllowlistEntry } from "./command-allowlist.js"
import type { WebhookNotifier } from "./webhook-notifier.js"
import {
  spawnAgentSession,
  cleanAgentLines,
  type SpawnAgentSessionDeps,
} from "./spawn/session-spawn.js"
import type { CompletionPolicySupervisor } from "./orchestration/supervisor.js"
import { parsePostureInput } from "./canonical-posture.js"
import { listUserPresets } from "./user-presets.js"
import { listRoles, spawnableRolesFor } from "./orchestration/role.js"
import type { RoleProfile } from "./orchestration/role.js"
import { loadDefaultRoleRegistry } from "./orchestration/role-registry.js"
import { buildCatalogProviderModels } from "./catalog-provider-models.js"
import type { CatalogProviderModel } from "./catalog-provider-models.js"
import type { CatalogRoute } from "./catalog-models.js"
import type { SandboxMode } from "@agentproto/command-sandbox"
import type { SandboxProviderResolver } from "./sandbox/adapters.js"
import type {
  WorktreeIsolationMode,
  WorktreeProvisioner,
} from "./git/isolation.js"
import { appUiToolId } from "./apps/ui-apps.js"
import {
  createSessionMessage,
  DECLARED_CC_ADDRESS,
  SHARED_CLAUDE_DESKTOP_ID,
  messageFrom,
  MESSAGE_KINDS,
  MESSAGE_URGENCIES,
  type MessageKind,
  type MessageUrgency,
} from "./messaging/session-message.js"
import type { Grant } from "@agentproto/policy"

import {
  defaultUrgencyForKind,
  registerMessageTools,
  findOperatorLabelHolder,
  resolveLiveLabelAddress,
  type ToolResult,
  type RegisterMessageToolsOptions,
} from "./messaging/message-tools.js"
import { registerPermissionsTools } from "./permissions/permissions-tools.js"
import { decide } from "./permissions/permissions.js"
import { createWorkspaceOfCwd } from "./workspace-binding.js"
import { postParentRelayMessage, relayTokenForSession } from "./orchestration/parent-relay.js"
import { SESSION_CHAT_APP_ID } from "@agentproto/apps"
import { redactSessionMounts } from "./sessions/descriptor-public.js"
import { currentTurnTaskReservation } from "./lifecycle/turn-task-context.js"
import { registerDesktopConversationAskTool } from "./conversations/desktop-conversations.js"

/** Strip CSI/SGR ANSI escape sequences and bare carriage returns.
 *
 * Removes:
 * - CSI/SGR sequences (\x1b[...): cursor movement, colors, etc.
 * - Bare \r (carriage return not followed by \n): within each line, keeps only text after the last \r
 *   This handles the case where bash echoes pasted content with \r as line separator,
 *   which would otherwise create visible duplication when the \r is rendered (moves cursor to column 0).
 *
 * Exported for test access. */
export function stripAnsi(s: string): string {
  // First remove CSI sequences
  let result = s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")

  // Then handle bare \r (carriage return) characters:
  // Normalize line endings: \r\n becomes just \n (so CRLF is treated as a single line ending)
  result = result.replace(/\r\n/g, "\n")

  // Now for any remaining bare \r within lines (between \n), keep only text after the last \r.
  // This simulates terminal behavior where \r resets to column 0.
  const lines = result.split("\n")
  result = lines
    .map(line => {
      const parts = line.split("\r")
      return parts[parts.length - 1]
    })
    .join("\n")

  return result
}


// ── agent_start response projection ──────────────────────────────────────
// `agent_start` answers with the spawned session's descriptor. The RAW
// descriptor carries the heavy fields, `availableCommands` (the harness's
// whole slash-command list), `appendSystemPrompt` (the AGENTS.md body),
// `availableModes`, `configOptions`, the full `mcpServers` specs, which
// together weigh ~29 KB on a realistic session (60 commands + AGENTS.md).
// None of them is needed to route the caller to the new session.
//
// The default answer is therefore the COMPACT projection: identity/routing
// fields + COUNTERS for the bulky ones, plus a `commandsRef` pointing at the
// `session_commands` tool that serves the command list page by page.
// `full: true` restores the raw descriptor byte for byte (the escape hatch,
// same precedent as `session_list` / `adapter_list`); `fields: [...]` is an
// explicit per-field allowlist (same precedent as `?fields=` on the HTTP
// session routes).

/** The compact `agent_start` answer, identity/routing + counters. */
export interface AgentStartCompactDescriptor extends Pick<SessionDescriptor, "worktreePreparation"> {
  id: string
  kind: SessionDescriptor["kind"]
  slug?: string
  name?: string
  label?: string
  title?: string
  status: SessionDescriptor["status"]
  alive?: boolean
  busy?: boolean
  awaitingInput?: boolean
  blockedOn?: string
  provisioning?: SessionDescriptor["provisioning"]
  workspaceSlug: string
  cwd?: string
  command: string
  pid: number | null
  adapterSlug?: string
  harness?: string
  adapterProvider?: string
  model?: string
  activeModel?: string
  mode?: string
  effort?: SessionDescriptor["effort"]
  posture?: SessionDescriptor["posture"]
  contextProfile?: SessionDescriptor["contextProfile"]
  route?: SessionDescriptor["route"]
  routeSelection?: SessionDescriptor["routeSelection"]
  accessProfile?: SessionDescriptor["accessProfile"]
  accessSlot?: SessionDescriptor["accessSlot"]
  auth?: SessionDescriptor["auth"]
  capabilities?: SessionDescriptor["capabilities"]
  /** The postures the adapter enforces natively (harness client reads it). */
  spawnEnforcedPostures?: string[]
  startedAt: string
  endedAt?: string
  lastActivityAt?: string
  exitCode?: number
  endedReason?: SessionDescriptor["endedReason"]
  parentSessionId?: string
  depth?: number
  origin?: string
  /** Spawn-time hints (e.g. `boardId`), the caller reads them back off the
   *  spawn answer. */
  meta?: SessionDescriptor["meta"]
  /** Lineage: the session this one continues / succeeds / was resumed from. */
  continuedFrom?: string
  succeeds?: string
  succeededBy?: string
  resumedFrom?: string
  resumeVia?: string
  /** Remote/sandbox routing: where the session actually runs. */
  remote?: boolean
  sandboxId?: string
  sandboxProvider?: string
  /** Requested vs actual backend and reason, for a composite provider. */
  sandboxProviderChoice?: SessionDescriptor["sandboxProviderChoice"]
  hostSessionId?: string
  hostFingerprint?: string
  externalHost?: string
  browserAdapterId?: string
  browserPort?: number
  browserBaseUrl?: string
  /** Worktree routing (the session's isolated checkout). */
  worktreePath?: string
  worktreeId?: string
  mainRepoPath?: string
  /** The AGENTS.md / RULES.md files the spawn resolved (paths, not bodies). */
  agentsMd?: string
  rulesMd?: string
  /** Usage scalars (cheap, always useful to a caller). */
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  contextSize?: number
  contextUsed?: number
  /** How many slash-commands the harness advertised (the LIST itself lives
   *  behind `session_commands`). */
  availableCommandsCount: number
  /** How many session modes the harness advertised. */
  availableModesCount: number
  /** How many live config options the harness advertised. */
  configOptionsCount: number
  /** How many MCP servers are mounted into the session. */
  mcpServerCount: number
  /** How many skills were resolved for the session. */
  skillsCount: number
  /** Where to read the command list: the `session_commands` tool, for THIS
   *  session. The pointer travels with the descriptor so a client never has
   *  to guess which tool serves the list. */
  commandsRef: { tool: string; sessionId: string }
}

/** The MCP tool that serves a session's slash-command list, page by page. */
export const SESSION_COMMANDS_TOOL = "session_commands"

/**
 * The default `agent_start` answer: the descriptor's identity/routing
 * fields plus counters for everything that got dropped.
 */
export const compactAgentStartDescriptor = (
  desc: SessionDescriptor,
): AgentStartCompactDescriptor => ({
  id: desc.id,
  kind: desc.kind,
  ...(desc.slug ? { slug: desc.slug } : {}),
  ...(desc.name ? { name: desc.name } : {}),
  ...(desc.label ? { label: desc.label } : {}),
  ...(desc.title ? { title: desc.title } : {}),
  status: desc.status,
  ...(desc.alive !== undefined ? { alive: desc.alive } : {}),
  ...(desc.busy !== undefined ? { busy: desc.busy } : {}),
  ...(desc.awaitingInput !== undefined ? { awaitingInput: desc.awaitingInput } : {}),
  ...(desc.blockedOn ? { blockedOn: desc.blockedOn } : {}),
  ...provisioningView(desc),
  workspaceSlug: desc.workspaceSlug,
  ...(desc.cwd ? { cwd: desc.cwd } : {}),
  command: desc.command,
  pid: desc.pid,
  ...(desc.adapterSlug ? { adapterSlug: desc.adapterSlug } : {}),
  ...((desc.harness ?? desc.adapterSlug) ? { harness: desc.harness ?? desc.adapterSlug } : {}),
  ...(desc.adapterProvider ? { adapterProvider: desc.adapterProvider } : {}),
  ...(desc.model ? { model: desc.model } : {}),
  ...(desc.activeModel ? { activeModel: desc.activeModel } : {}),
  ...(desc.mode ? { mode: desc.mode } : {}),
  ...(desc.effort ? { effort: desc.effort } : {}),
  ...(desc.posture !== undefined ? { posture: desc.posture } : {}),
  ...(desc.contextProfile ? { contextProfile: desc.contextProfile } : {}),
  ...(desc.route ? { route: desc.route } : {}),
  ...(desc.routeSelection ? { routeSelection: desc.routeSelection } : {}),
  ...(desc.accessProfile ? { accessProfile: desc.accessProfile } : {}),
  ...(desc.accessSlot ? { accessSlot: desc.accessSlot } : {}),
  ...(desc.auth ? { auth: desc.auth } : {}),
  ...(desc.capabilities ? { capabilities: desc.capabilities } : {}),
  ...(desc.spawnEnforcedPostures ? { spawnEnforcedPostures: desc.spawnEnforcedPostures } : {}),
  startedAt: desc.startedAt,
  ...(desc.endedAt ? { endedAt: desc.endedAt } : {}),
  ...(desc.lastActivityAt ? { lastActivityAt: desc.lastActivityAt } : {}),
  ...(desc.exitCode !== undefined ? { exitCode: desc.exitCode } : {}),
  ...(desc.endedReason ? { endedReason: desc.endedReason } : {}),
  ...(desc.parentSessionId ? { parentSessionId: desc.parentSessionId } : {}),
  ...(desc.depth !== undefined ? { depth: desc.depth } : {}),
  ...(desc.origin ? { origin: desc.origin } : {}),
  ...(desc.meta ? { meta: desc.meta } : {}),
  ...(desc.continuedFrom ? { continuedFrom: desc.continuedFrom } : {}),
  ...(desc.succeeds ? { succeeds: desc.succeeds } : {}),
  ...(desc.succeededBy ? { succeededBy: desc.succeededBy } : {}),
  ...(desc.resumedFrom ? { resumedFrom: desc.resumedFrom } : {}),
  ...(desc.resumeVia ? { resumeVia: desc.resumeVia } : {}),
  ...(desc.remote ? { remote: desc.remote } : {}),
  ...(desc.sandboxId ? { sandboxId: desc.sandboxId } : {}),
  ...(desc.sandboxProvider ? { sandboxProvider: desc.sandboxProvider } : {}),
  ...(desc.sandboxProviderChoice ? { sandboxProviderChoice: desc.sandboxProviderChoice } : {}),
  ...(desc.hostSessionId ? { hostSessionId: desc.hostSessionId } : {}),
  ...(desc.hostFingerprint ? { hostFingerprint: desc.hostFingerprint } : {}),
  ...(desc.externalHost ? { externalHost: desc.externalHost } : {}),
  ...(desc.browserAdapterId ? { browserAdapterId: desc.browserAdapterId } : {}),
  ...(desc.browserPort !== undefined ? { browserPort: desc.browserPort } : {}),
  ...(desc.browserBaseUrl ? { browserBaseUrl: desc.browserBaseUrl } : {}),
  ...(desc.worktreePath ? { worktreePath: desc.worktreePath } : {}),
  ...(desc.worktreeId ? { worktreeId: desc.worktreeId } : {}),
  ...(desc.mainRepoPath ? { mainRepoPath: desc.mainRepoPath } : {}),
  ...(desc.agentsMd ? { agentsMd: desc.agentsMd } : {}),
  ...(desc.rulesMd ? { rulesMd: desc.rulesMd } : {}),
  ...(desc.costUsd !== undefined ? { costUsd: desc.costUsd } : {}),
  ...(desc.tokensIn !== undefined ? { tokensIn: desc.tokensIn } : {}),
  ...(desc.tokensOut !== undefined ? { tokensOut: desc.tokensOut } : {}),
  ...(desc.contextSize !== undefined ? { contextSize: desc.contextSize } : {}),
  ...(desc.contextUsed !== undefined ? { contextUsed: desc.contextUsed } : {}),
  availableCommandsCount: desc.availableCommands?.length ?? 0,
  availableModesCount: desc.availableModes?.length ?? 0,
  configOptionsCount: desc.configOptions?.length ?? 0,
  mcpServerCount: desc.mcpServers?.length ?? 0,
  skillsCount: desc.skills?.length ?? 0,
  commandsRef: { tool: SESSION_COMMANDS_TOOL, sessionId: desc.id },
})

/**
 * Build `agent_start`'s response body.
 *
 *  - default (`full` absent, `fields` absent), the COMPACT projection.
 *  - `full: true`, the RAW descriptor, byte for byte the pre-projection
 *    answer (the escape hatch; no field is added, dropped or renamed),
 *    except that mount secrets in `mcpServers` are redacted.
 *  - `fields: [...]`, an explicit allowlist over the answer; the named
 *    fields are served from the raw descriptor (so a caller can ask for a
 *    single heavy field on purpose), the compact counters stay available,
 *    and `id` is always kept.
 */
export function buildAgentStartResponseBody(
  descriptor: SessionDescriptor,
  extras: Record<string, unknown> = {},
  opts: { full?: boolean; fields?: readonly string[] } = {},
): Record<string, unknown> {
  const compact = compactAgentStartDescriptor(descriptor)
  // Mount secrets (`mcpServers[].env` / `.headers`) are redacted even on the
  // raw paths: this body is a tool result, not the stored descriptor.
  const raw = redactSessionMounts({ ...descriptor }) as Record<string, unknown>
  const body: Record<string, unknown> = opts.fields
    ? { ...raw, ...compact, ...extras }
    : opts.full
      ? { ...raw, ...extras }
      : { ...compact, ...extras }
  if (!opts.fields) return body
  const allowed = new Set<string>([...opts.fields, "id"])
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(body)) {
    if (allowed.has(key)) out[key] = body[key]
  }
  return out
}

// ── session-id argument aliasing ──────────────────────────────────────────
// `agent_start` returns the session as `{ "id": "sess_…" }`, but the drive
// tools (`agent_prompt` / `agent_output` / `agent_kill`) historically took
// `sessionId`. Passing the natural `{ id }` shape back therefore failed with a
// Zod error, forcing a failed call per tool to learn the field name. These
// tools now accept EITHER field (additive, back-compat): `sessionId` stays the
// documented primary; `id` is a first-class alias so an agent can pipe
// `agent_start`'s return straight through.
const sessionIdField = z
  .string()
  .optional()
  .describe(
    "Session id (as returned by agent_start). Accepts either `sessionId` or " +
      "its alias `id` — pass whichever you have.",
  )
const driveSessionIdField = z
  .string()
  .optional()
  .describe("Session id, or \`label:<operatorLabel>\` for the one live session carrying it. Alias: \`id\`.")
const sessionIdAliasField = z
  .string()
  .optional()
  .describe("Alias for `sessionId` — the `id` field returned by agent_start.")

/** Coalesce the `sessionId` / `id` alias pair. */
function resolveSessionIdArg(input: {
  sessionId?: string
  id?: string
}): string | undefined {
  return input.sessionId ?? input.id
}

/** Uniform error when neither `sessionId` nor `id` was supplied. */
function missingSessionIdError(tool: string): {
  content: { type: "text"; text: string }[]
  isError: true
} {
  return {
    content: [
      {
        type: "text",
        text: `${tool}: missing session id — pass \`sessionId\` (or its alias \`id\`).`,
      },
    ],
    isError: true,
  }
}

export interface RegisterAgentToolsOptions {
  registry: SessionsRegistry
  /** Optional (BOOTSTRAP P7b) — device-mirror sync hook (device-mirror.ts's
   *  `syncDeviceMirror` pre-bound to the daemon's registry + host registry).
   *  `agent_output` calls it before reading so a device-sandboxed session's
   *  HOST turns land in the transcript first. The hook no-ops for local
   *  sessions, so wiring it unconditionally costs nothing. */
  deviceMirrorSync?: (idOrName: string) => Promise<unknown>
  /** Optional adapter resolver — required for `agent_start`
   *  (the others work with raw spawn sessions too). When unset the
   *  start tool returns a clear error pointing at the host wiring. */
  resolveAgentAdapter?: AgentAdapterResolver
  /** Optional adapter lister — when wired, exposes `adapter_list`
   *  MCP tool. Without it the tool returns a clear "not configured"
   *  error pointing at the host wiring. */
  listAgentAdapters?: AgentAdapterLister
  /** Optional harness capability-discovery lister — when wired, exposes
   *  `harness_capabilities` MCP tool. Without it the tool returns a clear
   *  "not configured" error pointing at the host wiring. */
  listHarnessCapabilities?: AdapterCapabilitiesLister
  /** Optional adapter installer — when wired, exposes `adapter_install`
   *  MCP tool (install a not-yet-installed harness by slug). Without it
   *  the tool returns a clear "not configured" error pointing at the host
   *  wiring. */
  installAgentAdapter?: AgentAdapterInstaller
  /** Optional catalog lister — when wired, exposes the read-only
   *  `catalog_models` MCP tool (SPEC §5). Without it the tool returns a
   *  clear "not configured" error pointing at the host wiring. */
  listCatalogModels?: CatalogModelsLister
  /** Mirrors `SpawnAgentSessionDeps.ensureLlmEndpointRunning` — threaded
   *  straight through to `agent_start`'s `spawnAgentSession` call so a
   *  spawn billing through the local `llm-endpoint` proxy self-heals the
   *  sidecar instead of assuming it's already running. Omitted ⇒ unchanged
   *  pre-existing behavior. */
  ensureLlmEndpointRunning?: SpawnAgentSessionDeps["ensureLlmEndpointRunning"]
  /** Workspace command allowlist loader for the stdio mount gate, wired by
   *  the host with the SAME workspace `command_execute` gates against.
   *  Omitted ⇒ the gate treats every session stdio mount as outside the
   *  allowlist. */
  loadCommandAllowlist?: () => Promise<readonly AllowlistEntry[]>
  /** The daemon's own plain `/mcp` gateway URL (e.g.
   *  `http://127.0.0.1:18790/mcp`). When set, `agent_start` with no
   *  caller-supplied `mcpServers` defaults to mounting this gateway for
   *  every on-host adapter (see `shouldInjectDaemonSelfMount`). The
   *  injected entry carries `callerSessionId=<own id>` and makes
   *  `agent_start` visible to `delegationReachFor`, preventing the
   *  session from being downgraded to executor at depth 0. An explicit
   *  `mcpServers: []` is still respected as a deliberate opt-out.
   *  Omitted -> no default. */
  daemonMcpUrl?: string
  /** Optional orchestrator-injection builder (WP3). When wired, the
   *  `orchestrator` field on `agent_start` mints a scoped
   *  sub-gateway token, builds the `mcpServers` entry pointing the
   *  child at `/mcp/orchestrator?scope=<token>`, and returns a
   *  `bindLifecycle` hook the handler calls (with the spawned session
   *  id) so the token is revoked when that session exits. Closed over
   *  the gateway's scope-token registry + HTTP port + session-event
   *  bus in `createGateway`. Omitted → `orchestrator` is rejected with
   *  a clear "not enabled" error. */
  buildOrchestratorMcp?: (opts: {
    tools?: readonly string[]
    /** Caller orchestrator scope (WP4) — when a child orchestrator
     *  spawns its OWN sub-orchestrator, the new token inherits depth+1
     *  and is bounded by the caller's tools (non-re-grant). */
    caller?: OrchestratorScope
    /** Override max depth for the minted child scope (clamped to the
     *  caller's, then HARD_MAX_DEPTH). */
    maxDepth?: number
    /** Override the child quota for the minted child scope (clamped to
     *  the caller's). */
    maxChildren?: number
  }) => {
    entry: AcpMcpServer
    bindLifecycle: (sessionId: string) => () => void
  }
  /** Calling orchestrator's scope (orchestrator WP4). Present ONLY on
   *  the scoped sub-gateway server (built per-request from a verified
   *  scope-token), absent on the root `/mcp` server. When present it is
   *  the identity of the orchestrator driving these tools, so:
   *    - spawns are attributed (`parentSessionId = ownerSessionId`,
   *      `depth = depth + 1`) and gated by the depth cap + child quota;
   *    - `agent_sessions_list`/`agent_kill` are restricted to the caller's
   *      subtree.
   *  Absent → full visibility, depth-0 spawns, no parent (today's root
   *  behaviour). */
  callerScope?: OrchestratorScope
  /** Daemon-derived id of the session driving THIS `/mcp` request, parsed from
   *  the trusted `?callerSessionId=` query the self-ref `mcpServers` URL
   *  carries (PR 7 / Gap 7). On the plain `/mcp` path (no `callerScope`) it is
   *  the implicit auto-parent: a spawn made by this session attaches under it
   *  by default (see `spawn-attach.ts`), so a supervisor's executors nest
   *  instead of orphaning. Absent → no auto-parent (attribution falls back to
   *  an explicit `parentSessionId` hint, if any). */
  callerSessionId?: string
  /** The session a valid session token on this `/mcp` request was minted for
   *  (AIP-46 §Session principals). Trusted transport data, never a tool
   *  argument: `index.ts` forwards the token's verified session. Threaded to
   *  `spawnAgentSession` as `callerCredentialSessionId` so the spawn proof
   *  gate can tell a claimed caller from a proven one. */
  credentialSessionId?: string
  /** The connecting client's source label from this `/mcp` request's `?origin=`
   *  query (#session-visibility) — cowork/vscode/codex/cron. Used as the
   *  DEFAULT `origin` for an `agent_start` that doesn't pass its own, so a
   *  spawn made by a non-session bridge client is attributed to its channel
   *  instead of landing as a bare top-level root. An explicit `input.origin`
   *  always wins. This is the daemon side of the auto-stamp the `agent_start`
   *  schema advertises. */
  mcpBridgeOrigin?: string
  /** Optional webhook notifier — when provided, per-session `notifyUrl`
   *  values from `agent_start` are registered on spawn and
   *  unregistered on exit via the session-event bus. */
  webhookNotifier?: WebhookNotifier
  /** Loads the custom (pack-carried) role registry — forwarded to
   *  `spawnAgentSession` (gates `agent_start`) and used directly by
   *  `role_list` (the introspection-only mirror of the same data), so
   *  the two can never disagree. Defaults to `loadDefaultRoleRegistry()`
   *  (`~/.agentproto/roles/` + adapter-carried packs) when omitted;
   *  tests inject a stub registry to avoid touching the real
   *  filesystem. */
  loadRoleRegistry?: () => Promise<Record<string, RoleProfile>>
  /** Resolves an `agent_start.sandbox` slug (or an inline spec's own
   *  `.provider`) to a concrete sandbox provider handle — forwarded to
   *  `spawnAgentSession`. Omitted → `sandbox` is rejected with
   *  `sandbox_provider_not_found`. */
  resolveSandboxProvider?: SandboxProviderResolver
  /** Provision a git worktree for an `agent_start.worktree` spawn — forwarded
   *  to `spawnAgentSession`. Injected at the composition root by a host that
   *  depends on `@agentproto/worktree` (the CLI). Omitted → a spawn the policy
   *  says to isolate is rejected with `worktree_provisioner_not_enabled`. */
  provisionWorktree?: WorktreeProvisioner
  /** Resolves the `worktrees.isolation` policy — forwarded to
   *  `spawnAgentSession`. Omitted → it reads `~/.agentproto/config.json`
   *  (env > config > `on-request`) itself. */
  resolveWorktreeIsolation?: () => Promise<WorktreeIsolationMode>
  /** Completion-policy supervisor (phase 4). When wired, an `agent_start`
   *  carrying `costBudget` auto-attaches a windowed cost-budget governance
   *  policy on the spawned session (`gate: { costBudget }`, `then: "emit"`) so
   *  the cap is evaluated at every turn-end. Omitted → the budget is still
   *  recorded on the session, but nothing auto-evaluates it (a caller can
   *  attach the same gate by hand via `policy_attach`). */
  supervisor?: CompletionPolicySupervisor
  /** Daemon default for `interrupt` when an `agent_prompt` / `message_parent`
   *  call leaves it UNSET — resolved from config.json's
   *  `defaults.agentPromptInterrupt` at the composition root (index.ts). An
   *  EXPLICIT `interrupt` on the call (true OR false) always wins. Omitted ⇒
   *  treated as `false` (today's queue-behind-the-turn behaviour). */
  defaultAgentPromptInterrupt?: boolean
  /** Whether the `@agentproto/session-chat` studio app is installed with a
   *  `ui` block — same check `builtin-apps.ts` uses to decide whether to
   *  mount the loopback-HTTP `agentproto_session_chat` launcher at all.
   *  Threaded here so `agent_start`'s `_meta.ui.resourceUri` (its
   *  auto-render binding) can point straight at the native MCP Apps tool
   *  (`ui://app_ui_session_chat/view`) once it exists, instead of the
   *  loopback launcher a strict-CSP host (Codex) can't fetch. Omitted →
   *  binds to the legacy `ui://agentproto_session_chat/view`, today's
   *  behaviour. */
  isSessionChatInstalled?: () => boolean
  /** config.json `defaults.messaging.allowSiblings` - lets `message_send` /
   *  `message_reply` reach a sibling (same parent). Default false. */
  messagingAllowSiblings?: boolean
  /** config.json `defaults.messaging.allowSameWorkspace` - lets
   *  `message_send` / `message_reply` reach any session of the SAME
   *  workspace, even without a tree edge. Default true. */
  messagingAllowSameWorkspace?: boolean
  /** config.json `defaults.messaging.peerBinding` - "slug" (default) or "verified". */
  messagingPeerBinding?: "slug" | "verified"
  /** config.json `defaults.messaging.peerGroups` - groups of workspace
   *  slugs. Lets `message_send` / `message_reply` reach a session whose
   *  workspace slug sits in the same group, even without a tree edge.
   *  Default [] (no cross-workspace link). */
  messagingPeerGroups?: string[][]
  /** config.json `defaults.messaging.grants` - explicit AIP-38
   *  `session:message` grants that may ADMIT a pair the tree and the
   *  switches refuse. Forwarded to `message_send` / `message_reply` and
   *  `permissions_explain`, never to `message_parent` (tree-only). */
  messagingGrants?: Grant[]
  /** config.json `defaults.messaging.agentInterrupt` — whether a SESSION
   *  sender's `urgency: "interrupt"` (or `message_parent`'s `interrupt:
   *  true`) may cancel the recipient's turn. Default "deny": downgraded to
   *  `steer`. Human (HTTP/CLI) senders always keep interrupt. */
  messagingAgentInterrupt?: "allow" | "deny"
  /** `delivery.apply` for the message tools (dead-recipient route). */
  deliveryApply?: RegisterMessageToolsOptions["deliveryApply"]
  /** config.json `defaults.messaging.anonymousSend` - "label" (default) or
   *  "block". Forwarded to `message_send` / `message_reply` and
   *  `permissions_explain`. */
  messagingAnonymousSend?: "block" | "label"
  /** config.json `defaults.messaging.labelAddressing` - "tree" (default) | "open" | "operator". */
  messagingLabelAddressing?: "open" | "tree" | "operator"
  /** `mcp.noCallerIdentity` — how the MCP gateway treats a call with no
   *  caller identity: `block` (default) refuses, `accept` allows an
   *  anonymous `message_send` as `claude-code`, `ask` parks it on a human
   *  approval. */
  noCallerIdentity?: "block" | "ask" | "accept"
  /** `ask` mode: raise a human approval for an identity-less send. */
  requestAnonymousMessageApproval?: RegisterMessageToolsOptions["requestAnonymousMessageApproval"]
}

export function registerAgentTools(
  server: McpServer,
  opts: RegisterAgentToolsOptions
): void {
  const {
    registry,
    resolveAgentAdapter,
    listAgentAdapters,
    listHarnessCapabilities,
    installAgentAdapter,
    listCatalogModels,
    buildOrchestratorMcp,
    callerScope,
    callerSessionId,
    credentialSessionId,
    mcpBridgeOrigin,
    webhookNotifier,
    daemonMcpUrl,
    loadRoleRegistry,
    resolveSandboxProvider,
    provisionWorktree,
    resolveWorktreeIsolation,
    supervisor,
    defaultAgentPromptInterrupt,
    isSessionChatInstalled,
    messagingAllowSiblings,
    messagingAllowSameWorkspace,
    messagingPeerBinding,
    messagingPeerGroups,
    messagingGrants,
    messagingAgentInterrupt,
    deliveryApply,
    messagingAnonymousSend,
    messagingLabelAddressing,
    noCallerIdentity,
    requestAnonymousMessageApproval,
    ensureLlmEndpointRunning,
    deviceMirrorSync,
    loadCommandAllowlist,
  } = opts
  // Effective `interrupt` when a call leaves it unset: config default, else
  // false. An explicit boolean on the call always wins (checked at each site).
  const interruptDefault = defaultAgentPromptInterrupt ?? false
  // agent_start's launch-card binding: the native MCP Apps tool once
  // `@agentproto/session-chat` is installed, else the loopback-HTTP launcher
  // builtin-apps.ts still mounts as a fallback. See
  // `RegisterAgentToolsOptions.isSessionChatInstalled`.
  const sessionChatResourceUri = isSessionChatInstalled?.()
    ? `ui://${appUiToolId(SESSION_CHAT_APP_ID)}/view`
    : "ui://agentproto_session_chat/view"

  // Effective caller identity for this `/mcp` request (session-owner.ts):
  // the scoped orchestrator gateway's verified scope first, else the trusted
  // `?callerSessionId=` query. `undefined` = the human operator.
  const effectiveCaller = (): string | undefined =>
    effectiveCallerSessionId(callerScope, callerSessionId)
  // Drive gate for the drive tools (drive-gate.ts): a call from another
  // agent session is refused unless the caller is the target's owner (the
  // session that spawned it), the session itself, an ancestor, or granted via
  // the target's `allowPromptFrom` list. The human operator always passes. An
  // explicit `defaults.messaging.grants` entry for the tool's action may admit
  // a caller the legacy gate refuses.
  const ownerGateText = (
    target: SessionDescriptor | undefined,
    tool: string,
  ): string | undefined => {
    if (!target) return undefined
    const gate = checkDrive({
      registry,
      ...(messagingGrants !== undefined ? { grants: messagingGrants } : {}),
      callerSessionId: effectiveCaller(),
      target,
      tool,
    })
    return gate.ok ? undefined : gate.message
  }

  // `sessionId` / `id` of a drive tool: a plain session id, or
  // `label:<operatorLabel>` (the one live session carrying that immutable
  // operator label). Only picks the target; the owner gate then runs on the
  // resolved session, so a label never widens who can drive it.
  const resolveDriveTarget = (
    tool: string,
    input: { sessionId?: string; id?: string },
  ): string | ToolResult => {
    const arg = resolveSessionIdArg(input)
    if (!arg) return missingSessionIdError(tool)
    let subtree: Set<string> | undefined
    const target = resolveLiveLabelAddress({
      registry,
      tool,
      to: arg,
      verb: "drive",
      ...(messagingLabelAddressing ? { defaultMode: messagingLabelAddressing } : {}),
      ...(effectiveCaller() !== undefined ? { callerId: effectiveCaller()! } : {}),
      mayReach: d => {
        // agent_kill from a scoped orchestrator is also bounded by its subtree.
        if (tool === "agent_kill" && callerScope) {
          subtree ??= collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
          if (!subtree.has(d.id)) return false
        }
        return checkDrive({
          registry,
          ...(messagingGrants !== undefined ? { grants: messagingGrants } : {}),
          callerSessionId: effectiveCaller(),
          target: d,
          tool,
        }).ok
      },
    })
    return "id" in target ? target.id : target
  }

  // ── agent_start ────────────────────────────────────────
  server.registerTool(
    "agent_start",
    {
      description:
        "Spawn a long-running agent CLI (claude-code, hermes, …) on the host; " +
      "the session stays alive across turns — call `agent_prompt` to continue. " +
      "Returns the session id + a COMPACT descriptor (identity/routing + counters); " +
      "`full:true` returns the whole descriptor, `fields:[...]` picks fields. The " +
      "slash-command list is served page by page by `session_commands`. " +
      'Field docs: tool_help {name:"agent_start", topic:"<field>"}',
      inputSchema: agentStartInputShape,
      // Session-chat widget: rendering agent_start's result auto-mounts the
      // session-chat launcher for the new session (ext-apps
      // `_meta.ui.resourceUri` at the tool-definition level — same mechanism
      // as the panel apps in mcp/apps-adapter.ts). The widget reads the
      // spawned `{ id: "sess_…" }` off the host's tool-result notification
      // and deep-links the installed `@agentproto/session-chat` app straight
      // into that session (apps/src/session-chat/panel.ts). The older
      // `ui://live_session/view` resource stays registered for its own
      // `live_session` tool and other consumers — only this binding moved.
      // `visibility:["model","app"]` keeps agent_start fully usable by the
      // model AND lets the widget re-call it if needed. `resourceUri` binds
      // to the native `app_ui_session_chat` MCP Apps tool once
      // `@agentproto/session-chat` is installed (`isSessionChatInstalled`
      // above) — the loopback-HTTP `agentproto_session_chat` launcher this
      // otherwise binds to is unreachable under a strict-CSP host (Codex),
      // and builtin-apps.ts stops mounting it once the native tool exists.
      _meta: {
        ui: {
          resourceUri: sessionChatResourceUri,
          visibility: ["model", "app"],
        },
      },
    },
    async input => {
      // PARENT RELAY: `remoteParent` is DAEMON-INTERNAL. The host daemon
      // sets it on the box daemon's `agent_start` when it boots a box
      // session - a ROOT-gateway call (no caller session, no orchestrator
      // scope). Any session caller (scoped sub-gateway or the self-ref
      // `?callerSessionId=` query) is refused: a remote parent names the
      // relay URL the session's reports (and its relay token) are sent to.
      if (
        (input.remoteParent !== undefined || input.credentialRelay !== undefined) &&
        (callerScope !== undefined || effectiveCaller() !== undefined)
      ) {
        return {
          content: [
            {
              type: "text",
              text:
                `agent_start: \`${input.remoteParent !== undefined ? "remoteParent" : "credentialRelay"}\` is ` +
                "daemon-internal (the host daemon forwards it into a box at spawn time) and cannot be " +
                "supplied by a session caller.",
            },
          ],
          isError: true,
        }
      }
      if (!resolveAgentAdapter) {
        return {
          content: [
            {
              type: "text",
              text:
                "agent_start is not enabled — the daemon was started without " +
                "an adapter resolver. Re-run the daemon with the `@agentproto/cli` " +
                "shim wired (see playground/scripts/gateway.ts).",
            },
          ],
          isError: true,
        }
      }
      const sessionPresets = await listUserPresets()
      const preset = input.presetId
        ? sessionPresets.find(entry => entry.id === input.presetId)
        : undefined
      if (input.presetId && !preset) {
        return {
          content: [{ type: "text", text: `agent_start: no user preset "${input.presetId}" found.` }],
          isError: true,
        }
      }
      // Default harness for a local endpoint bind: `inference` with no
      // explicit adapter/harness/preset defaults to "pi" (SESSION-INFERENCE-
      // BINDING item 3) — the lightest-weight harness against a small local
      // model. Lowest precedence: an explicit adapter/harness/preset choice
      // always wins.
      const harnessChoice = resolveHarnessAlias(input, preset)
      const adapter = harnessChoice.harness ?? (input.inference ? "pi" : undefined)
      // AIP-66 `cloud` spawn with no adapter/harness/preset choice: the
      // VENDOR's cloud adapter is resolved inside spawnAgentSession
      // (resolveCloudSpawn) — pass the placeholder its `adapter: string`
      // type demands rather than failing here. A cloud spawn that names a
      // foreign harness is still refused there, by name
      // (`cloud_spawn_refused`, naming the vendor's allowed harnesses).
      if (!adapter && !input.cloud) {
        return {
          content: [{ type: "text", text: "agent_start: harness is required unless the selected preset provides one." }],
          isError: true,
        }
      }
      const { presetId: _presetId, posture: rawPosture, succeeds: rawSucceeds, full: _full, fields: _fields, parent: declaredParent, labelAddressing: spawnLabelAddressing, exclusiveLabel, ...spawnInput } = input
      // Declared parent (`agent_start.parent`): for a caller the daemon cannot
      // identify. A call that already carries an identity attaches under it
      // automatically, so a declaration there is refused rather than allowed to
      // re-parent (the caller's own `parentSessionId` hint is the existing path).
      // The shared, unverified `claude-desktop` identity names a host, not a
      // session (no hook inbox / socket wake), so it may declare its own
      // `cc:<session_id>` as parent: the child's follow-ups then reach a row that
      // can be woken. Declared, not proven; only the `cc:` form is accepted.
      const sharedDesktopCaller =
        callerScope === undefined && effectiveCaller() === SHARED_CLAUDE_DESKTOP_ID
      // A caller the bridge attested as `cc:<id>` (x-agentproto-claude-session)
      // already attaches under that row. A declaration equal to it is redundant
      // and accepted (no regression for clients that keep sending it); one that
      // differs is refused: the attested identity wins, a declaration never
      // re-parents it.
      const attestedCc =
        callerScope === undefined && effectiveCaller() !== undefined && DECLARED_CC_ADDRESS.test(effectiveCaller()!)
      if (declaredParent !== undefined && attestedCc && declaredParent !== effectiveCaller()) {
        return {
          content: [
            {
              type: "text",
              text:
                `agent_start: \`parent\` "${declaredParent}" differs from the Claude Code session this call is ` +
                `attested as (\`${effectiveCaller()}\`); the call attaches under it automatically. Omit \`parent\`.`,
            },
          ],
          isError: true,
        }
      }
      if (
        declaredParent !== undefined &&
        (callerScope !== undefined || effectiveCaller() !== undefined) &&
        !sharedDesktopCaller &&
        !attestedCc
      ) {
        return {
          content: [
            {
              type: "text",
              text:
                "agent_start: `parent` is only for callers without a session identity; " +
                "this call is attributed to a session and attaches under it automatically.",
            },
          ],
          isError: true,
        }
      }
      if (declaredParent !== undefined && sharedDesktopCaller && !DECLARED_CC_ADDRESS.test(declaredParent)) {
        return {
          content: [
            {
              type: "text",
              text:
                "agent_start: from the shared `claude-desktop` identity, `parent` must be your own " +
                "declared Claude Code address `cc:<session_id>`.",
            },
          ],
          isError: true,
        }
      }
      const anonymousCall =
        callerScope === undefined && effectiveCaller() === undefined && noCallerIdentity === "accept"
      // Lineage handover (`agent_start.succeeds`): the caller declares that
      // THIS new session takes over another session's position in the spawn
      // tree. Authorized to the human operator, the replaced session itself
      // and the session that owns it - checked BEFORE the spawn so an
      // unauthorized declaration never creates a session.
      let succeedsFrom: SessionDescriptor | undefined
      if (rawSucceeds) {
        const from = registry.get(rawSucceeds)
        if (!from) {
          return {
            content: [
              {
                type: "text",
                text: `agent_start: \`succeeds\` names session "${rawSucceeds}", which does not exist.`,
              },
            ],
            isError: true,
          }
        }
        const gate = checkSuccessorDeclaration({
          callerSessionId: effectiveCaller(),
          from,
        })
        if (!gate.ok) {
          return {
            content: [
              {
                type: "text",
                text: `agent_start: \`succeeds\` refused - ${gate.message}`,
              },
            ],
            isError: true,
          }
        }
        succeedsFrom = from
      }
      // Opt-in `exclusiveLabel`: one LIVE holder per operatorLabel. A declared
      // succession (`succeeds` naming the holder) is the legit hand-over.
      const exclusiveLabelValue = input.label?.trim()
      // Same conditions as the operator-label stamp (operator spawn, no parent):
      // an operator spawn is the only shape where the label is the operator's
      // own, hence the only shape this opt-in guards.
      const exclusiveRoot = Boolean(exclusiveLabel && exclusiveLabelValue && effectiveCaller() === undefined && !spawnInput.parentSessionId && !declaredParent)
      if (exclusiveRoot) {
        const holder = findLiveLabelHolder(registry, exclusiveLabelValue!, succeedsFrom?.id)
        if (holder) {
          return {
            content: [
              {
                type: "text",
                text:
                  `agent_start: label_in_use - live session "${holder.id}" already carries the ` +
                  `operatorLabel "${exclusiveLabelValue}". Pass \`succeeds: "${holder.id}"\` to take it over, or pick another label.`,
              },
            ],
            isError: true,
          }
        }
      }
      // MCP task projection: the host reserved the session id and the first turn's ticket before this call ran.
      // Record the task durably, then spawn under exactly those ids; the ledger entry exists before the session.
      const taskReservation = currentTurnTaskReservation()
      const releaseLabel = exclusiveRoot ? reserveOperatorLabel(registry, exclusiveLabelValue!) : undefined
      if (exclusiveRoot && !releaseLabel) {
        return { isError: true, content: [{ type: "text", text: "agent_start: label_in_use - an exclusive spawn with this label is already starting." }] }
      }
      let result
      try {
        if (taskReservation?.sessionId !== undefined) {
          try {
            taskReservation.commit(taskReservation.sessionId)
          } catch (err) {
            return {
              content: [{ type: "text", text: `agent_start: could not record the task: ${err instanceof Error ? err.message : String(err)}` }],
              isError: true,
            }
          }
          registry.expectFirstTurnTicket(taskReservation.sessionId, taskReservation.promptId)
        }
        result = await spawnAgentSession(
          {
            registry,
            resolveAgentAdapter,
            buildOrchestratorMcp,
            daemonMcpUrl,
            callerScope,
            ...(credentialSessionId ? { callerCredentialSessionId: credentialSessionId } : {}),
            webhookNotifier,
            loadRoleRegistry,
            resolveSandboxProvider,
            ...(provisionWorktree ? { provisionWorktree } : {}),
            ...(resolveWorktreeIsolation ? { resolveWorktreeIsolation } : {}),
            ...(listCatalogModels ? { listCatalogModels } : {}),
            ...(ensureLlmEndpointRunning ? { ensureLlmEndpointRunning } : {}),
            // Lets the generic `adapter_not_found` error name the installed
            // adapters (session-spawn.ts) instead of only saying "install it".
            ...(listAgentAdapters ? { listAgentAdapters } : {}),
            ...(loadCommandAllowlist ? { loadCommandAllowlist } : {}),
          },
          {
            ...spawnInput,
            ...((): { harnessWarnings?: string[] } => {
              const harnessWarnings = [
                ...(input.role !== undefined && input.agent === undefined ? [ROLE_ALIAS_DEPRECATION] : []),
                ...harnessChoice.warnings.map(w => `agent_start: ${w}`),
              ]
              return harnessWarnings.length > 0 ? { harnessWarnings } : {}
            })(),
            ...(taskReservation?.sessionId !== undefined ? { reservedSessionId: taskReservation.sessionId } : {}),
            adapter: adapter ?? CLOUD_ADAPTER_PLACEHOLDER,
            // Both keys carry the ONE resolved slug, so the spawn core's
            // `harness ?? adapter` reads and its `adapter` reads agree.
            ...(adapter ? { harness: adapter } : {}),
            // Auto-stamp the source channel: fall back to the connecting
            // client's `?origin=` label unless an explicit `input.origin` wins.
            ...(!spawnInput.origin && mcpBridgeOrigin ? { origin: mcpBridgeOrigin } : {}),
            // The trusted caller id (from `?callerSessionId=`) becomes the
            // implicit auto-parent — attach-by-default without the caller
            // passing its own id. An explicit `parentSessionId` still outranks
            // it in `decideSpawnAttach`.
            ...(callerSessionId ? { autoParentSessionId: callerSessionId } : {}),
            // A declared parent is a lineage hint (descriptor-only, same trust as
            // a declared `replyTo` address); an explicit `parentSessionId` wins.
            ...(declaredParent !== undefined && spawnInput.parentSessionId === undefined
              ? { parentSessionId: declaredParent }
              : {}),
            // Identity-less call let through by `mcp.noCallerIdentity: accept`:
            // spawned as a root tagged anonymous, with no elevation.
            ...(anonymousCall ? { anonymousCaller: true } : {}),
            // AIP-46 rule 4: who may name an operator is decided from the
            // daemon-derived caller, overwriting anything the request carried.
            callerSessionId: effectiveCaller(),
            ...(rawPosture ? { posture: parsePostureInput(rawPosture) } : {}),
            ...(preset ? { preset } : {}),
            ...(sessionPresets.length > 0 ? { sessionPresets } : {}),
          },
        )
      } finally {
        releaseLabel?.()
      }
      if (result.ok) {
        // A deduped spawn returned an EXISTING session: the reserved id never came to exist.
        if (taskReservation?.sessionId !== undefined && result.descriptor.id !== taskReservation.sessionId) {
          registry.releaseFirstTurnTicket(taskReservation.sessionId)
        }
        // Best-effort post-spawn attaches: their failures must never sink an
        // otherwise-successful spawn; each pushes a non-fatal warning instead.
        //
        // Spawn-time drive-policy opt-in (`agent_start.allowPromptFrom`):
        // list extra caller sessions allowed to drive the new session
        // besides its owner/the operator. The registry persists the row.
        const attachWarnings: string[] = []
        // Operator-assigned label (`SessionDescriptor.operatorLabel`):
        // stamped ONLY when this spawn carried no caller session (human
        // operator / operator-side client), no resolved parent, and created a
        // fresh session. It is what `label:` entries in `allowPromptFrom`
        // match on. Check the resolved descriptor because `attach` /
        // `autoParentSessionId` can derive a parent.
        const spawnLabel = input.label?.trim()
        if (spawnLabelAddressing && !result.deduped) {
          try {
            registry.setLabelAddressing(result.descriptor.id, spawnLabelAddressing)
          } catch (err) {
            attachWarnings.push(
              `labelAddressing apply failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        }
        const spawnMode = spawnLabelAddressing ?? messagingLabelAddressing ?? "tree"
        const hasResolvedParent =
          typeof result.descriptor.parentSessionId === "string" &&
          result.descriptor.parentSessionId.length > 0
        if (
          spawnLabel &&
          !result.deduped &&
          effectiveCaller() === undefined &&
          !hasResolvedParent
        ) {
          try {
            registry.setOperatorLabel(result.descriptor.id, spawnLabel)
          } catch (err) {
            attachWarnings.push(
              `operatorLabel apply failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        } else if (
          // Family name: a session that spawns a child with a label owns that
          // name inside its family (itself + its children). Only the parent
          // can set it; a sibling or an outsider cannot, and a clash with a
          // sibling is refused (the child still starts, unlabelled).
          spawnLabel &&
          !result.deduped &&
          hasResolvedParent &&
          effectiveCaller() !== undefined &&
          result.descriptor.parentSessionId === effectiveCaller() &&
          spawnMode !== "operator"
        ) {
          const holder = findOperatorLabelHolder(
            registry,
            { ...result.descriptor, labelAddressing: spawnMode },
            spawnLabel,
            messagingLabelAddressing,
          )
          if (holder) {
            attachWarnings.push(
              `label "${spawnLabel}" not usable as a \`label:\` address: already carried by session ` +
                `"${holder.id}" in the same family; address the new session by id.`,
            )
          } else {
            try {
              registry.setOperatorLabel(result.descriptor.id, spawnLabel)
            } catch (err) {
              attachWarnings.push(
                `operatorLabel apply failed: ${err instanceof Error ? err.message : String(err)}`,
              )
            }
          }
        }
        // The shared `claude-desktop` identity declares `parent: "cc:<id>"`, so
        // the child's recorded owner is a `cc:` row that no Desktop MCP call can
        // present (calls arrive as `claude-desktop`). Unless the caller said
        // otherwise, grant `claude-desktop` so its own supervisor can drive the
        // child. An explicit list, including `[]` (opt-out), is never touched.
        const defaultDesktopDriveGrant =
          sharedDesktopCaller &&
          declaredParent !== undefined &&
          input.allowPromptFrom === undefined &&
          !result.deduped &&
          result.descriptor.parentSessionId === declaredParent
        const effectiveAllowPromptFrom = defaultDesktopDriveGrant
          ? [SHARED_CLAUDE_DESKTOP_ID]
          : input.allowPromptFrom
        if (effectiveAllowPromptFrom?.length) {
          try {
            registry.setPromptPolicy(result.descriptor.id, effectiveAllowPromptFrom)
          } catch (err) {
            attachWarnings.push(
              `allowPromptFrom apply failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        }
        // freshly-spawned session. The gate carries the spawned session id
        // explicitly (so a profile-scoped budget resolves THAT session's
        // profileRef) and `then: "emit"` trips `policy:failed` on windowed
        // overage — it never kills the session (that's the orthogonal scalar
        // `maxCostUsd` cap). Best-effort: the attach failure rides back as a
        // non-fatal warning rather than turning the spawn into an error.
        let costBudgetPolicyId: string | undefined
        if (input.costBudget && supervisor && !result.deduped) {
          try {
            const state = supervisor.attach({
              sessionId: result.descriptor.id,
              gate: { costBudget: input.costBudget, sessionId: result.descriptor.id },
              then: "emit",
            })
            costBudgetPolicyId = state.policyId
          } catch (err) {
            attachWarnings.push(
              `cost-budget policy auto-attach failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        }
        // Lineage handover: the new session takes over the replaced row's
        // children (drive rights + `message_parent` routing follow the moved
        // `parentSessionId` pointer). Best-effort - a failed handover rides
        // back as a warning, it never fails the spawn.
        let lineageHandover: LineageHandoverOutcome | undefined
        if (succeedsFrom) {
          try {
            lineageHandover = handoverLineage({
              registry,
              from: succeedsFrom.id,
              to: result.descriptor.id,
              reason: "succeeds",
              actor: promptCallerLabel(effectiveCaller()),
            })
          } catch (err) {
            attachWarnings.push(
              `lineage handover failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        }
        // The predecessor hands the exclusive label over with the position.
        if (exclusiveLabel && succeedsFrom && spawnLabel && succeedsFrom.operatorLabel === spawnLabel) {
          try {
            registry.setOperatorLabel(succeedsFrom.id, undefined)
          } catch {
            // best-effort
          }
        }
        // Built AFTER the handover so its failure warning rides back too.
        const warnings = [...(result.warnings ?? []), ...attachWarnings]
        const body = buildAgentStartResponseBody(
          result.descriptor,
          {
            ...(result.output ? { output: result.output } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
            ...(result.deduped ? { deduped: true } : {}),
            ...(result.dedupeSource ? { dedupeSource: result.dedupeSource } : {}),
            ...(costBudgetPolicyId ? { costBudgetPolicyId } : {}),
            ...(lineageHandover ? { lineageHandover } : {}),
          },
          {
            ...(input.full ? { full: true } : {}),
            ...(input.fields ? { fields: input.fields } : {}),
          },
        )
        return {
          content: [{ type: "text", text: JSON.stringify(body) }],
        }
      }
      if (taskReservation?.sessionId !== undefined) registry.releaseFirstTurnTicket(taskReservation.sessionId)
      // The orchestrator guardrail errors + the role-spawn gate have
      // always been reported as a structured JSON blob (error/message/
      // +details); every other failure is a plain-text message.
      // Preserved verbatim here so the MCP tool's output shape doesn't
      // change under this refactor. AIP-66 `cloud_spawn_refused` joins the
      // structured set so MCP callers can branch on the code (HTTP already
      // surfaces it as `error` via `spawnFailureStatus`'s body).
      const text =
        result.code === "orchestrator_max_depth_exceeded" ||
        result.code === "orchestrator_child_quota_exceeded" ||
        result.code === "role_spawn_denied" ||
        result.code === "cloud_spawn_refused" ||
        result.code === "operator_unresolvable" ||
        result.code === "delegation_denied" ||
        result.code === "auth_profile_denied" ||
        result.code === "stdio_mount_denied" ||
        result.code === "sandbox_preflight_failed" ||
        result.code === "sandbox_egress_all_cooling" ||
        result.code === "sandbox_placement_exhausted" ||
        result.code === "placement_invalid" ||
        result.code === "identity_unverified" ||
        result.code === "identity_mismatch"
          ? JSON.stringify(
              { error: result.code, message: result.message, ...result.details },
              null,
              2,
            )
          : result.message
      return {
        content: [{ type: "text", text }],
        isError: true,
      }
    }
  )

  // ── agent_prompt ───────────────────────────────────────
  server.tool(
    "agent_prompt",
    "Send a follow-up prompt to a live session (multi-turn, no respawn) and return immediately. " +
      "Mid-turn it steers when supported, else queues; `interrupt` redirects the same session. " +
      "Details: tool_help {name:\"agent_prompt\"}.",
    {
      sessionId: driveSessionIdField,
      id: sessionIdAliasField,
      prompt: opaqueSchema(promptInputSchema).describe(
        `The next user turn — plain text, or a content block / block array for a multimodal turn. Details: tool_help {name:"agent_prompt", topic:"prompt"}`
      ),
      interrupt: z
        .boolean()
        .optional()
        .describe("When mid-turn, cancel the in-flight turn and deliver now, instead of queueing."),
      queue: z
        .boolean()
        .optional()
        .describe("When mid-turn, queue FIFO and dispatch once the current turn ends. Default true."),
      steer: z
        .boolean()
        .optional()
        .describe("Steer into a running turn when supported (default true); false = queue."),
      deliverWithin: z
        .number()
        .positive()
        .optional()
        .describe("Seconds; force a still-queued prompt through after this long."),
      deliverWithinVia: z
        .enum(["auto", "steer", "interrupt"])
        .optional()
        .describe("Forcing mode; auto (default) = steer, else interrupt."),
      dedupeKey: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Retry-safe key; a repeat within 24h answers delivery 'duplicate'."),
    },
    async input => {
      const sessionId = resolveDriveTarget("agent_prompt", input)
      if (typeof sessionId !== "string") return sessionId
      // Session-owner gate: only the session's owner (the caller that
      // spawned it, per its `parentSessionId`), the session itself, the
      // operator, or a caller named in its `allowPromptFrom` list may drive
      // it — any other agent session is refused here, daemon-side, so the
      // rule doesn't depend on the caller's tool listing.
      const caller = effectiveCaller()
      const promptOwnerError = ownerGateText(registry.get(sessionId), "agent_prompt")
      if (promptOwnerError) return ownerGateError("agent_prompt", promptOwnerError)
      try {
        // enqueuePrompt awaits admission (resume attempt + the dead/
        // wrong-kind/busy checks) before resolving, then fires the
        // turn itself without waiting for it to drain — long turns
        // don't block this tool call. Only the awaited admission
        // phase can reject, so a dead session (killed by a daemon
        // restart, exited, errored) or a session already mid-turn
        // (and not `interrupt`ed) surfaces here as a real tool error
        // instead of a lying `{queued: true}` for a prompt that goes
        // nowhere. The caller polls agent_output for the turn's actual
        // progress/completion.
        // Prompt provenance: when this call is attributed to a session (the
        // scoped orchestrator gateway's verified scope, else the trusted
        // `?callerSessionId=` self-ref query), record the injected turn as
        // that agent's — a transcript view then shows the supervisor as the
        // author instead of "you". An unattributed call (a human operator
        // driving the MCP surface directly) stays source-less.
        const promptSource = callerScope?.ownerSessionId ?? callerSessionId
        // Explicit `interrupt` (true OR false) wins; UNSET falls back to the
        // configurable daemon default.
        const effectiveInterrupt = input.interrupt ?? interruptDefault
        // MCP task projection: record the task durably (ledger entry, reserved ticket) BEFORE the prompt
        // reaches the session or its queue; the same ticket then tags the queue item and the turn.
        const taskReservation = currentTurnTaskReservation()
        if (taskReservation) taskReservation.commit(sessionId)
        const result = await registry.enqueuePrompt(sessionId, input.prompt, {
          ...(taskReservation ? { promptId: taskReservation.promptId } : {}),
          interrupt: effectiveInterrupt,
          // Queue by default: a mid-turn session holds the prompt in its
          // FIFO queue and dispatches it at turn end, so callers never
          // lose a prompt to the busy rejection. Explicit `queue: false`
          // restores the old reject-when-busy behavior.
          queue: input.queue ?? true,
          steer: input.steer ?? true,
          ...(input.deliverWithin !== undefined
            ? {
                deliverWithinMs: Math.round(input.deliverWithin * 1000),
                deliverVia: input.deliverWithinVia ?? "auto",
              }
            : {}),
          ...(input.dedupeKey !== undefined ? { dedupeKey: input.dedupeKey } : {}),
          ...(promptSource ? { source: `agent:${promptSource}` } : {}),
        })
        // Self-documenting loop: the prompt actually parked behind an
        // in-flight turn (mid-turn + not interrupted) AND the caller never
        // said anything about `interrupt` — surface the option at the exact
        // moment it's missing, so it won't be delivered until the current
        // turn ends.
        const pending = result.pending ?? result.queued
        const duplicate = result.duplicate === true
        // Session events: record WHO sent this prompt — the calling session
        // id, or the literal `"operator"` for a call with no caller session.
        // A duplicate sent nothing, so it must not be noted as a prompt.
        if (!duplicate) registry.noteSessionPrompt(sessionId, promptCallerLabel(caller), pending)
        const delivery = result.delivery ?? (result.queued ? "queued-mid-turn" : "delivered")
        const hintQueued = pending && input.interrupt === undefined && !duplicate
        return {
          content: [
            {
              type: "text",
              // `pending` leads so a truncated read still shows it. `queued`
              // is legacy ("accepted") and stays true for compatibility, except
              // for a duplicate, which accepted nothing — `pending` /
              // `delivery` are the unambiguous signals.
              text: JSON.stringify(
                {
                  ok: true,
                  pending,
                  delivery,
                  ...(result.deliveredAt ? { deliveredAt: result.deliveredAt } : {}),
                  sessionId,
                  queued: !duplicate,
                  ...(result.queueId ? { queueId: result.queueId } : {}),
                  ...(duplicate ? { duplicate: true } : {}),
                  ...(hintQueued
                    ? {
                        hint:
                          "NOT delivered yet — it will only be delivered when " +
                          "the target's CURRENT turn ends. If it's urgent, " +
                          "re-send with interrupt: true (cancels the in-flight " +
                          "turn and redirects the session onto this prompt now), " +
                          "or set deliverWithin.",
                      }
                    : {}),
                },
                null,
                2
              ),
            },
          ],
        }
      } catch (err) {
        if (err instanceof SessionRetiredError) {
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: false, ...retiredErrorWire(err) }) }],
            isError: true,
          }
        }
        // With `queue: false` explicitly set, a mid-turn rejection must
        // name the caller's alternatives verbatim — the old bare
        // "wait for it to finish or cancel" gave no actionable path.
        let message = err instanceof Error ? err.message : String(err)
        if (input.queue === false && message.includes("is mid-turn")) {
          message = message.replace(
            "wait for it to finish or cancel",
            "pass queue: true, or use `agentproto sessions prompt`"
          )
        }
        return {
          content: [
            {
              type: "text",
              text: `agent_prompt: ${message}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── message_parent ─────────────────────────────────────
  // The child→parent half of the supervision channel. `agent_prompt` is a
  // delegation tool (drive ANY session by id, stripped from executor
  // children); this one is deliberately not: it takes no session id, the
  // daemon resolves the caller's own recorded `parentSessionId`, and it can
  // reach nothing else — which is why it stays out of
  // `DELEGATION_TOOL_NAMES` and is granted role-independently. Delivery
  // goes through `registry.sendMessage` like every typed message: routed by
  // urgency (fyi / next-turn / steer / interrupt), never concatenated with
  // another prompt, and a child can't cut its parent's turn unless the
  // operator granted it (`defaults.messaging.agentInterrupt: "allow"`).
  server.tool(
    "message_parent",
    "Report UP to your parent/supervisor (result, progress, blocker). The daemon resolves " +
      "your recorded parent; a dead parent routes to its live successor/ancestor. " +
      "Details: tool_help {name:\"message_parent\"}.",
    {
      message: z
        .string()
        .min(1)
        .describe("The message to deliver to your parent session (plain text)."),
      interrupt: z
        .boolean()
        .optional()
        .describe("Ask to cancel the parent's in-flight turn; honoured only when allowed, else steer."),
      urgency: z
        .enum(MESSAGE_URGENCIES as [MessageUrgency, ...MessageUrgency[]])
        .optional()
        .describe(
          "fyi | next-turn | steer | interrupt. Default: steer for blocker/question, next-turn otherwise."
        ),
      replyTo: z.string().optional().describe("Id of a parent message this answers (msg_…)."),
      kind: z
        .enum(MESSAGE_KINDS as [MessageKind, ...MessageKind[]])
        .optional()
        .describe("report (default) | question | blocker | done | notice."),
    },
    async input => {
      const fail = (text: string) => ({
        content: [{ type: "text" as const, text }],
        isError: true,
      })
      // The scoped gateway's token is the caller's identity; on the plain
      // `/mcp` path the trusted `?callerSessionId=` self-ref query is —
      // same precedence as spawn attribution (spawn-attach.ts).
      const selfId = callerScope?.ownerSessionId ?? callerSessionId
      if (!selfId) {
        return fail(
          "message_parent: cannot identify the calling session — this tool " +
            "needs gateway access attributed to a session (a scoped " +
            "orchestrator gateway, or a daemon `/mcp` URL carrying " +
            "`?callerSessionId=`). A human/root caller has no parent to message."
        )
      }
      const self = registry.get(selfId)
      if (!self) {
        return fail(`message_parent: calling session "${selfId}" is not in the registry.`)
      }
      // PARENT RELAY: a session running INSIDE a box (E2B / computer) has
      // no local parent row: the parent lives in the HOST daemon's registry
      // (see `docs/lineage-handover.md`). When the host forwarded a remote
      // parent at spawn time, the report is RELAYED to the host's relay
      // endpoint instead of being looked up locally: the host delivers it
      // to the parent as if it were local (kind/urgency preserved). A
      // session with a LOCAL parent always takes the local path.
      if (self.remoteParent && !self.parentSessionId) {
        const remote = self.remoteParent
        // The relay TOKEN is a secret and lives in memory only (never on the
        // descriptor, never on disk - see `parent-relay.ts`). A session that
        // was restored from disk after a daemon restart has no token any
        // more: say so clearly instead of posting an unauthenticated report.
        const relayToken = relayTokenForSession(selfId)
        if (!relayToken) {
          return fail(
            `message_parent: relay token lost after restart - the host parent ` +
              `session "${remote.sessionId}" can no longer be reached from this ` +
              `session (the relay token is never persisted).`,
          )
        }
        const effectiveRemoteInterrupt = input.interrupt ?? interruptDefault
        const remoteKind = input.kind ?? "report"
        const remoteUrgency: MessageUrgency = effectiveRemoteInterrupt
          ? "interrupt"
          : (input.urgency ?? defaultUrgencyForKind(remoteKind))
        const relayed = await postParentRelayMessage({ ...remote, token: relayToken }, {
          message: input.message,
          kind: remoteKind,
          urgency: remoteUrgency,
          ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        })
        if (!relayed.ok) {
          return fail(
            `message_parent: could not relay the report to the host parent ` +
              `session "${remote.sessionId}": ${relayed.message}`,
          )
        }
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: true,
                relayed: true,
                parentSessionId: remote.sessionId,
                messageId: relayed.messageId,
                delivery: relayed.delivery,
                urgencyApplied: relayed.urgencyApplied,
              }),
            },
          ],
        }
      }
      let parentId = self.parentSessionId
      if (!parentId || parentId === selfId) {
        return fail(
          "message_parent: this session has no recorded parent — it was " +
            "spawned at the root, so there is no one to report up to."
        )
      }
      let parent = registry.get(parentId)
      if (!parent) {
        return fail(`message_parent: parent session "${parentId}" no longer exists.`)
      }
      if (!isLiveSession(parent)) {
        // Dead parent: re-attach to its live declared successor, else the
        // nearest live ancestor, so the child regains a reachable parent (and
        // the successor its drive rights). No live target: keep the error.
        const deadParent = parent
        const target = resolveLiveParent(registry, deadParent.id)
        let moved = false
        if (target && target.id !== selfId) {
          try {
            registry.reassignParent(selfId, target.id)
            moved = true
          } catch {
            // A cycle (target inside this session's own subtree): leave the
            // tree alone and report the original dead parent below.
          }
        }
        if (!target || !moved) {
          return fail(
            `message_parent: parent session "${parentId}" is not running ` +
              `(status: ${deadParent.status}) - the message cannot be delivered` +
              (target ? "." : "; no live successor or ancestor to report to.")
          )
        }
        registry.emitLineageHandover?.({
          type: "session:lineage-handover",
          sessionId: deadParent.id,
          successorSessionId: target.id,
          adopted: [selfId],
          skipped: [],
          reason: "message_parent",
          actor: selfId,
          ts: new Date().toISOString(),
        })
        parentId = target.id
        parent = target
      }
      // The daemon-attested envelope: `from` comes from the verified caller
      // identity + the tree, never from the input. The parent sees it as an
      // `<agentproto-message from="child" session=…>` tag and its transcript
      // records a `session-message`, not a user prompt.
      // Explicit `interrupt` (true OR false) wins; UNSET falls back to the
      // configurable daemon default (symmetric with agent_prompt).
      const effectiveInterrupt = input.interrupt ?? interruptDefault
      const kind = input.kind ?? "report"
      const urgency: MessageUrgency = effectiveInterrupt
        ? "interrupt"
        : (input.urgency ?? defaultUrgencyForKind(kind))
      // Same ACL as every other messaging entry point (permissions.ts):
      // the caller's own recorded parent always holds the `child` relation,
      // so this never refuses today; it is routed for one predicate.
      const principal = { kind: "session", session: self } as const
      const resource = { kind: "session", session: parent } as const
      const messagingPolicy = {
        messaging: {
          allowSiblings: messagingAllowSiblings === true,
          ...(messagingAllowSameWorkspace !== undefined ? { allowSameWorkspace: messagingAllowSameWorkspace } : {}),
          ...(messagingPeerGroups ? { peerGroups: messagingPeerGroups } : {}),
          ...(messagingPeerBinding ? { peerBinding: messagingPeerBinding } : {}),
          agentInterrupt: messagingAgentInterrupt ?? "deny",
        },
        workspaceOfCwd: createWorkspaceOfCwd(),
      }
      const decision = decide(principal, "session.message", resource, messagingPolicy)
      if (!decision.allow || !decision.relation) {
        return fail(`message_parent: ${decision.reason}`)
      }
      const interruptDecision = decide(principal, "session.message.interrupt", resource, messagingPolicy)
      const envelope = createSessionMessage({
        to: parentId,
        from: messageFrom(self, decision.relation),
        text: input.message,
        kind,
        urgency,
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      })
      const done = (
        delivery: "enqueued" | "queued-next-turn" | "interrupted" | "waited" | "steered",
        extra?: Record<string, unknown>,
      ) => ({
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              ok: true,
              parentSessionId: parentId,
              messageId: envelope.id,
              delivery,
              ...extra,
            }),
          },
        ],
      })
      // `source` AND `origin` both carry `child:<sessionId>` — the turn's
      // provenance and the queue UI's label. Keyed on the session id, not the
      // child-settable label.
      const provenance = `child:${selfId}`
      // One delivery path for every typed message (`registry.sendMessage`):
      // a parent parked in `inbox_wait` gets the report as that call's
      // result (waiter-first); otherwise it's kept in the parent's inbox and
      // dispatched now (idle), steered into its running turn, or parked as
      // its OWN queued turn (busy) — never string-glued onto another prompt.
      let result: Awaited<ReturnType<SessionsRegistry["sendMessage"]>>
      try {
        result = await registry.sendMessage(envelope, {
          source: provenance,
          origin: provenance,
          decision,
          allowInterrupt: interruptDecision.allow,
        })
      } catch (err) {
        return fail(
          `message_parent: could not deliver to parent session "${parentId}" — ` +
            (err instanceof Error ? err.message : String(err))
        )
      }
      const applied = {
        urgencyApplied: result.urgencyApplied,
        ...(result.wake ? { wake: result.wake } : {}),
        ...(result.desktopWake ? { desktopWake: result.desktopWake } : {}),
        ...(result.urgencyApplied !== urgency && result.delivered?.via !== "wait"
          ? { note: `requested urgency "${urgency}" was delivered as "${result.urgencyApplied}"` }
          : {}),
      }
      if (result.delivered?.via === "wait") return done("waited", applied)
      if (result.delivered?.via === "steer") return done("steered", applied)
      if (result.delivered?.via === "interrupt") return done("interrupted", applied)
      if (!result.queued) return done("enqueued", applied)
      // Self-documenting loop: the parent is mid-turn, so this report waits
      // for its CURRENT turn to end — surface the faster tier when the
      // caller didn't ask for one.
      return done("queued-next-turn", {
        ...applied,
        ...(input.urgency === undefined && input.interrupt === undefined && urgency === "next-turn"
          ? {
              hint:
                "Message queued — it will only reach the parent when its " +
                "CURRENT turn ends. If it needs attention now, re-send with " +
                "urgency: \"steer\" (or kind: \"blocker\") to inject it into " +
                "the parent's running turn.",
            }
          : {}),
      })
    }
  )

  // ── message_send / message_reply / inbox_* ─────────
  const messageSend = registerMessageTools(server, {
    registry,
    ...(callerScope ? { callerScope } : {}),
    ...(callerSessionId ? { callerSessionId } : {}),
    ...(messagingAllowSiblings ? { allowSiblings: true } : {}),
    ...(messagingAllowSameWorkspace === false ? { allowSameWorkspace: false } : {}),
    ...(messagingPeerBinding ? { peerBinding: messagingPeerBinding } : {}),
    workspaceOfCwd: createWorkspaceOfCwd(),
    ...(messagingPeerGroups && messagingPeerGroups.length > 0
      ? { peerGroups: messagingPeerGroups }
      : {}),
    ...(messagingGrants && messagingGrants.length > 0 ? { messagingGrants } : {}),
    ...(messagingAgentInterrupt === "allow" ? { allowInterrupt: true } : {}),
    ...(messagingAnonymousSend ? { anonymousSend: messagingAnonymousSend } : {}),
    ...(messagingLabelAddressing ? { labelAddressing: messagingLabelAddressing } : {}),
    ...(noCallerIdentity ? { noCallerIdentity } : {}),
    ...(requestAnonymousMessageApproval ? { requestAnonymousMessageApproval } : {}),
    ...(deliveryApply ? { deliveryApply } : {}),
  })
  // Claude Desktop conversation ask: sends through the SAME path as message_send.
  registerDesktopConversationAskTool(server, {
    registry,
    send: messageSend.sendAsCaller,
    workspaceOfCwd: createWorkspaceOfCwd(),
  })
  // ── permissions_explain (read-only twin of decide()) ─────────
  registerPermissionsTools(server, {
    registry,
    ...(callerScope ? { callerScope } : {}),
    ...(callerSessionId ? { callerSessionId } : {}),
    ...(messagingAllowSiblings ? { allowSiblings: true } : {}),
    ...(messagingAllowSameWorkspace !== undefined
      ? { allowSameWorkspace: messagingAllowSameWorkspace }
      : {}),
    ...(messagingPeerGroups && messagingPeerGroups.length > 0
      ? { peerGroups: messagingPeerGroups }
      : {}),
    ...(messagingGrants && messagingGrants.length > 0 ? { messagingGrants } : {}),
    ...(messagingPeerBinding ? { peerBinding: messagingPeerBinding } : {}),
    workspaceOfCwd: createWorkspaceOfCwd(),
    ...(messagingAgentInterrupt === "allow" ? { allowInterrupt: true } : {}),
    ...(messagingAnonymousSend ? { anonymousSend: messagingAnonymousSend } : {}),
  })

  // ── agent_output ───────────────────────────────────
  server.tool(
    "agent_output",
    "Tail the recent output of a session. Returns the last N lines of the " +
      "ring buffer (stdout + stderr inter-leaved, newest last). Use this to read " +
      "an agent's reply after `agent_prompt`.",
    {
      sessionId: sessionIdField,
      id: sessionIdAliasField,
      lastN: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("Max lines to return. Default 80, max 500."),
      clean: mcpBool
        .optional()
        .describe(
          "Strip ANSI codes and drop framing/decoration lines, returning human-readable text."
        ),
    },
    async input => {
      const sessionId = resolveSessionIdArg(input)
      if (!sessionId) return missingSessionIdError("agent_output")
      // BOOTSTRAP P7b — device-mirror read sync: pull the host's new turns
      // into the transcript/descriptor before tailing (best-effort, device
      // sessions only — the hook no-ops for local sessions).
      if (deviceMirrorSync) {
        try {
          await deviceMirrorSync(sessionId)
        } catch {
          // never fail a read over the sync hook
        }
      }
      const desc = registry.get(sessionId)
      if (!desc) {
        return {
          content: [
            { type: "text", text: `agent_output: no session "${sessionId}"` },
          ],
          isError: true,
        }
      }
      // Best-effort tail — the live ring while the session has one, or the
      // final text recovered from the row / transcript once it is terminal
      // (its rings are cleared at exit — see SessionsRegistry.readOutputTail).
      const limit = input.lastN ?? 80
      const tail = registry.readOutputTail(sessionId, limit)
      let output = input.clean ? cleanAgentLines(tail) : tail
      // Resilience: a tool-busy turn emits `[tool]`/`[tool-result]` lines but
      // little or no assistant text, and clean mode strips those — so an agent
      // working hard (reading, writing files, installing) surfaces as an EMPTY
      // `lines`, which reads as "idle/stuck" to a polling orchestrator. When
      // clean output is empty but the ring HAS content, fall back to the
      // ANSI-stripped raw tail so the session's activity is always visible and
      // polling agent_output is a reliable liveness/progress signal.
      let activityFallback = false
      if (input.clean && output.length === 0 && tail.length > 0) {
        output = tail
          .map(stripAnsi)
          .map(l => l.trimEnd())
          .filter(l => l.trim().length > 0)
          .slice(-limit)
        activityFallback = output.length > 0
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                sessionId,
                status: desc.status,
                currentPhase: desc.currentPhase,
                toolCallsThisTurn: desc.toolCallsThisTurn,
                lastOutputAt: desc.lastOutputAt,
                // Distinct liveness heartbeat: advances on ANY adapter-process
                // activity (streamed thinking/text deltas, tool traffic), even
                // across a stretch where the coalesced ring emits no new LINE
                // and `lastOutputAt` looks frozen. A monitor compares the two —
                // `lastActivityAt` moving while `lastOutputAt` is stale means
                // "alive and working", not "stalled". See SessionDescriptor.
                ...(desc.lastActivityAt ? { lastActivityAt: desc.lastActivityAt } : {}),
                ...(desc.secondsSinceLastActivity !== undefined
                  ? { secondsSinceLastActivity: desc.secondsSinceLastActivity }
                  : {}),
                // processAlive is a live OS query stamped by registry.get().
                ...(desc.processAlive !== undefined ? { processAlive: desc.processAlive } : {}),
                // Surfaced so a caller can distinguish "idle" from "mid tool
                // call" without guessing from empty output.
                ...(desc.blockedOn ? { blockedOn: desc.blockedOn } : {}),
                // Device-spawn first-turn failure (bad model id / host-side
                // adapter error) — see `SessionDescriptor.firstTurnFailed`.
                // The underlying host error line rides the `lines` tail above
                // (surfaced as a `notice` by the sandbox proxy).
                ...(desc.firstTurnFailed ? { firstTurnFailed: true } : {}),
                ...(activityFallback ? { activityFallback: true } : {}),
                // An ended session's derived outcome (what it produced) —
                // the ring above is empty for a row reloaded after a restart.
                ...(desc.outcome ? { outcome: desc.outcome } : {}),
                lines: output,
              },
              null,
              2
            ),
          },
        ],
      }
    }
  )

  // ── agent_kill ─────────────────────────────────────────
  server.tool(
    "agent_kill",
    "Stop a session — SIGTERM the underlying child + close the agent protocol " +
      "session. Use to free resources after the operator is done, or when a " +
      "session is wedged. Called with `reason: \"completed\"` on a session " +
      "that's ALREADY ended, this instead relabels its outcome as completed " +
      "(the \"mark as completed\" affordance) rather than erroring — " +
      "`reason: \"stopped\"` (or omitted) on an already-ended session stays a " +
      "no-op.",
    {
      sessionId: driveSessionIdField,
      id: sessionIdAliasField,
      reason: z
        .enum(["completed", "stopped"])
        .optional()
        .describe(
          "`completed` if it finished its work, `stopped` (default) if cut off " +
            "early; recorded as `operator-completed` / `operator-stopped`.",
        ),
      outcome: stopOutcomeSchema
        .optional()
        .describe(
          "Outcome to record: `{verdict: done|failed|abandoned|needs-input, " +
            "reason, question, errorKind: quota|upstream|timeout|crash|logic|none, " +
            "nextStep, by, note}`. Alone (no `reason`) on an ended session it " +
            "only relabels.",
        ),
    },
    async input => {
      const sessionId = resolveDriveTarget("agent_kill", input)
      if (typeof sessionId !== "string") return sessionId
      // NOTE: no session-owner gate here — a scoped orchestrator's refusal
      // shape (the structured `orchestrator_session_out_of_scope` error at
      // the subtree check below) and its subtree authority are pre-existing
      // behaviour; the owner gate runs after that check and only for
      // callers without a callerScope.
      const parsedOutcome = parseStopOutcome(input.outcome)
      if (!parsedOutcome.ok) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: "invalid_outcome", message: parsedOutcome.error }) }],
          isError: true,
        }
      }
      const outcome = parsedOutcome.outcome
      const ended = ((): boolean => {
        const st = registry.get(sessionId)?.status
        return st === "exited" || st === "killed" || st === "error"
      })()
      // An outcome with no explicit reason: label-only on an ended row; on a
      // live row `done` reads as completed, anything else as stopped.
      const endReason =
        outcome && input.reason === undefined
          ? ended
            ? undefined
            : outcome.verdict === "done"
              ? "operator-completed"
              : "operator-stopped"
          : input.reason === "completed"
            ? "operator-completed"
            : "operator-stopped"
      // Subtree scoping (WP4): on the scoped sub-gateway a child
      // orchestrator may only kill sessions in its own subtree — never
      // an arbitrary id (e.g. a sibling's, or the root operator's). Full
      // list (includeArchived) so an archived ancestor doesn't sever the
      // parent→child graph collectSubtree's BFS walks.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(sessionId)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    error: "orchestrator_session_out_of_scope",
                    message:
                      `agent_kill: session "${sessionId}" is not in ` +
                      `your subtree — a scoped orchestrator can only kill sessions ` +
                      `it (transitively) spawned. No action taken.`,
                    ok: false,
                    sessionId,
                  },
                  null,
                  2,
                ),
              },
            ],
            isError: true,
          }
        }
      }
      // Session-owner gate: only the target's owner (the caller that
      // spawned it), an ancestor in the spawn tree, the session itself, the
      // operator, or an `allowPromptFrom` grantee may kill it. Skipped when
      // the scoped-orchestrator subtree check above already authorized (or
      // refused) the call. NOTE: no session-owner gate above the
      // scoped-orchestrator subtree check — a scoped orchestrator's refusal
      // shape (the structured `orchestrator_session_out_of_scope` error)
      // and its subtree authority are pre-existing behaviour.
      if (callerScope === undefined) {
        const killOwnerError = ownerGateText(registry.get(sessionId), "agent_kill")
        if (killOwnerError) return ownerGateError("agent_kill", killOwnerError)
      }
      const ok = registry.kill(sessionId, undefined, endReason, outcome)
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok, sessionId }),
          },
        ],
      }
    }
  )

  // ── agent_interrupt ─────────────────────────────────────
  server.tool(
    "agent_interrupt",
    "Cancel the in-flight turn on a live agent session and leave the session " +
      "alive and idle. Unlike `agent_kill` (ends the session entirely), the " +
      "session stays alive and ready for the next `agent_prompt`. Unlike " +
      "`agent_prompt({interrupt: true})` (which requires a next prompt to " +
      "redirect onto), this takes no prompt — it's just stop. Prompts " +
      "already queued behind the cancelled turn are NOT dispatched by the " +
      "stop: they stay queued and run after the next turn that ends on its " +
      "own. No-op (`wasBusy: false`) on an already-idle or terminal session.",
    {
      sessionId: driveSessionIdField,
      id: sessionIdAliasField,
    },
    async input => {
      const sessionId = resolveDriveTarget("agent_interrupt", input)
      if (typeof sessionId !== "string") return sessionId
      const interruptOwnerError = ownerGateText(registry.get(sessionId), "agent_interrupt")
      if (interruptOwnerError) return ownerGateError("agent_interrupt", interruptOwnerError)
      try {
        const { wasBusy } = await registry.interruptSession(sessionId)
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, sessionId, wasBusy }),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `agent_interrupt: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── agent_set_prompt_policy ─────────────────────────────
  server.tool(
    "agent_set_prompt_policy",
    "Set who besides this session's owner (the caller that spawned it, or " +
      "the operator for a root spawn) may drive it through the daemon's " +
      "drive tools (`agent_prompt` / `agent_interrupt` / `agent_kill` / " +
      "`session_restart` / `session_continue_fresh`). Pass session ids, or " +
      "[\"any\"] for all; pass an empty array to reset to owner+operator " +
      "only. Only the session itself, the session that spawned it, and the " +
      "human operator may change this policy.",
    {
      sessionId: sessionIdField,
      id: sessionIdAliasField,
      allowPromptFrom: z
        .array(z.string().min(1))
        .describe(
          "Session ids allowed to drive the session, [\"any\"], or \"label:<label>\" / \"label:<prefix>*\" entries. Empty array = default (owner + operator only)."
        ),
    },
    async input => {
      const sessionId = resolveSessionIdArg(input)
      if (!sessionId) return missingSessionIdError("agent_set_prompt_policy")
      const target = registry.get(sessionId)
      if (!target) {
        return {
          content: [
            { type: "text", text: `agent_set_prompt_policy: no session "${sessionId}"` },
          ],
          isError: true,
        }
      }
      const gate = checkPromptPolicyEditor({
        callerSessionId: effectiveCaller(),
        target,
      })
      if (!gate.ok) return ownerGateError("agent_set_prompt_policy", gate.message)
      try {
        const desc = registry.setPromptPolicy(sessionId, input.allowPromptFrom)
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { ok: true, sessionId, allowPromptFrom: desc.allowPromptFrom ?? [] },
                null,
                2,
              ),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `agent_set_prompt_policy: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── agent_set_operator_label ─────────────────────────────
  server.tool(
    "agent_set_operator_label",
    "Stamp a session's operator-assigned `operatorLabel`: the name " +
      "`message_send to:\"label:<label>\"` and `agent_prompt` / `agent_interrupt` / " +
      "`agent_kill` `id:\"label:<label>\"` resolve to the one live session carrying it. " +
      "The human operator may stamp any session. A session may stamp one on a " +
      "session it OWNS (a child it spawned, or a descendant of it), so a " +
      "supervisor can give its children a stable name; the shared `claude-desktop` " +
      "identity may do so for a child it spawned with `parent: \"cc:<id>\"`. " +
      "A session may NOT stamp its own label, nor one on a session it does not " +
      "own. A label carried by any other non-archived session, live or dead, is " +
      "refused for a session caller. The label on a session with a parent is an address only: " +
      "`allowPromptFrom` `label:` entries, `operatorDelegates` and label-keyed " +
      "grants match root sessions only. Also lets the operator label a lineage " +
      "that has lived by resume/continue-fresh since before it got one. " +
      "Pass an empty string to clear it. Details: `tool_help {name:\"agent_set_operator_label\"}`.",
    {
      sessionId: sessionIdField,
      id: sessionIdAliasField,
      operatorLabel: z
        .string()
        .describe("The operator-assigned label to stamp, or \"\" to clear it."),
    },
    async input => {
      const sessionId = resolveSessionIdArg(input)
      if (!sessionId) return missingSessionIdError("agent_set_operator_label")
      const target = registry.get(sessionId)
      if (!target) {
        return {
          content: [
            { type: "text", text: `agent_set_operator_label: no session "${sessionId}"` },
          ],
          isError: true,
        }
      }
      const operatorLabel = input.operatorLabel.trim() || undefined
      const caller = effectiveCaller()
      if (caller !== undefined) {
        const stamp = checkOperatorLabelStamp({
          callerSessionId: caller,
          target,
          parentOf: id => registry.get(id)?.parentSessionId,
          succeededByOf: id => registry.get(id)?.succeededBy,
          isLiveOf: id => {
            const d = registry.get(id)
            return d !== undefined && isLiveSession(d)
          },
        })
        if (!stamp.ok) return ownerGateError("agent_set_operator_label", stamp.message)
        if (operatorLabel !== undefined) {
          // Any non-archived holder counts, dead or retired: a brain that is
          // down between two restarts still owns its name and takes it back on
          // rebirth. For a child the namespace is its family (siblings) plus
          // root labels; a predecessor in its restart chain is the same lineage.
          const holder = findOperatorLabelHolder(registry, target, operatorLabel, messagingLabelAddressing)
          if (holder) {
            const state = isRetired(holder) ? `${holder.status}, retired` : holder.status
            return {
              content: [
                {
                  type: "text",
                  text:
                    `agent_set_operator_label: the label "${operatorLabel}" is already carried by session ` +
                    `"${holder.id}" (status: ${state}). A dead or retired session keeps its label until it ` +
                    `is archived, so a session that comes back keeps its name. Pick another label.`,
                },
              ],
              isError: true,
            }
          }
        }
      }
      try {
        const desc = registry.setOperatorLabel(sessionId, operatorLabel)
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { ok: true, sessionId, operatorLabel: desc.operatorLabel ?? null },
                null,
                2,
              ),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `agent_set_operator_label: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── agent_set_model ─────────────────────────────────────
  server.tool(
    "agent_set_model",
    "Switch the model on a LIVE agent-cli session without restarting it — " +
      "the mid-session counterpart to picking a model at `agent_start` time. " +
      "Dispatches on the adapter's own apply strategy: a session whose " +
      "adapter selects models via ACP session config or a `/model` control " +
      "turn switches live; one that takes its model as a spawn-time CLI " +
      "argument (e.g. codex) can't, and reports " +
      "`{applied:false, reason:\"requires-restart\"}` instead of failing. " +
      "Never throws on a rejected switch — check `applied` in the result.",
    {
      sessionId: sessionIdField,
      id: sessionIdAliasField,
      model: z.string().describe("Model id to switch to."),
    },
    async input => {
      const sessionId = resolveSessionIdArg(input)
      if (!sessionId) return missingSessionIdError("agent_set_model")
      try {
        const result = await registry.setModel(sessionId, input.model)
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, sessionId, ...result }),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `agent_set_model: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── agent_set_effort ─────────────────────────────────────
  server.tool(
    "agent_set_effort",
    "Switch the reasoning/compute budget (effort) on a LIVE agent-cli session " +
      "without restarting it — the effort-axis counterpart to `agent_set_model`. " +
      "Applied via the adapter's ACP session config. Effort is model-dependent: " +
      "the same label means a different budget across models and some labels are " +
      "model-gated (opus offers `ultracode`, haiku doesn't), so a label the " +
      "current model rejects reports `{applied:false, reason}` instead of " +
      "failing. Never throws on a rejected switch — check `applied` in the result.",
    {
      sessionId: sessionIdField,
      id: sessionIdAliasField,
      effort: z
        .string()
        .describe(
          "Effort label to switch to (e.g. low/medium/high/xhigh/max/ultracode; " +
            "the accepted set is model-dependent).",
        ),
    },
    async input => {
      const sessionId = resolveSessionIdArg(input)
      if (!sessionId) return missingSessionIdError("agent_set_effort")
      try {
        const result = await registry.setEffort(sessionId, input.effort)
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, sessionId, ...result }),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `agent_set_effort: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── agent_set_posture ─────────────────────────────────────
  server.tool(
    "agent_set_posture",
    "Switch the posture (what the agent may DO — plan / accept-edits / bypass / " +
      "read-only, or a raw harness mode id) on a LIVE agent-cli session. When the " +
      "posture maps to a NATIVE mode the harness advertises, it switches live " +
      "(`applied:true`). When there is no native mode (the posture would have to " +
      "be prompt-injected or applied at spawn), it is NOT forced live — the " +
      "result is `{applied:false, reason:\"requires-restart\"}` so the caller can " +
      "re-apply it through a session restart instead. Never throws on a rejected " +
      "switch — check `applied`.",
    {
      sessionId: sessionIdField,
      id: sessionIdAliasField,
      posture: z
        .string()
        .describe(
          "Posture to switch to: a canonical value (default/plan/accept-edits/" +
            "bypass/read-only) or a raw harness mode id.",
        ),
    },
    async input => {
      const sessionId = resolveSessionIdArg(input)
      if (!sessionId) return missingSessionIdError("agent_set_posture")
      try {
        const result = await registry.setPosture(sessionId, parsePostureInput(input.posture))
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ ok: true, sessionId, ...result }),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `agent_set_posture: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── agent_sessions_list ───────────────────────────────────────
  // Migrated onto the AIP contract layer (defineTool + implementTool +
  // toMcpTool) with the shared `paginated()` transformer — the same
  // pattern as session_list (#1201). COMPACT BY DEFAULT: each row is a
  // slim projection mirroring session_list's compact view; `full: true`
  // (or `compact: false`) returns the complete, unprojected descriptor.
  const compactAgentSessionItem = (s: SessionDescriptor) => ({
    id: s.id,
    kind: s.kind,
    name: s.name,
    label: s.label,
    status: s.status,
    ...provisioningView(s),
    pty: s.pty,
    command: s.command,
    cwd: s.cwd,
    adapterSlug: s.adapterSlug,
    harness: s.harness ?? s.adapterSlug,
    model: s.model,
    busy: s.busy,
    awaitingInput: s.awaitingInput,
    blockedOn: s.blockedOn,
    ...(s.capabilities?.steering ? { steering: true } : {}),
    lastActivityAt: s.lastActivityAt,
    startedAt: s.startedAt,
    exitCode: s.exitCode,
    depth: s.depth,
    parentSessionId: s.parentSessionId,
    usageSource: s.usageSource,
    billing: s.billing,
    paidCostUsd: s.paidCostUsd,
    costUsd: s.costUsd,
    tokensIn: s.tokensIn,
    tokensOut: s.tokensOut,
    contextSize: s.contextSize,
    contextSizeSource: s.contextSizeSource,
    contextUsed: s.contextUsed,
    ...(s.remote !== undefined ? { remote: s.remote } : {}),
    ...(s.sandboxId ? { sandboxId: s.sandboxId } : {}),
    ...(s.sandboxProvider ? { sandboxProvider: s.sandboxProvider } : {}),
    ...(s.adapterSessionId ? { adapterSessionId: s.adapterSessionId } : {}),
    ...(s.lastTurnErroredAt !== undefined ? { lastTurnErroredAt: s.lastTurnErroredAt } : {}),
    ...(s.lastTurnErrorMessage !== undefined ? { lastTurnErrorMessage: s.lastTurnErrorMessage } : {}),
    ...(s.lastTurnReason !== undefined ? { lastTurnReason: s.lastTurnReason } : {}),
    ...(s.lastTurnEmpty !== undefined ? { lastTurnEmpty: s.lastTurnEmpty } : {}),
    ...(s.firstTurnFailed ? { firstTurnFailed: true as const } : {}),
    ...(s.stats !== undefined ? { stats: s.stats } : {}),
  })
  const agentSessionsListSchema = z.object({
    kind: z
      .enum(["terminal", "agent-cli", "command", "all"])
      .optional()
      .describe(
        "Optional override of the default `agent-cli` filter. `all` returns every kind."
      ),
    onlyAlive: z
      .boolean()
      .optional()
      .describe("When true, only running/starting sessions. Default false."),
    status: z
      .enum(["starting", "running", "exited", "killed", "error"])
      .optional()
      .describe("Filter by exact status (overrides onlyAlive)."),
    includeArchived: z
      .boolean()
      .optional()
      .describe("Also include archived sessions. Default false."),
    stats: statsParamSchema.describe(
      "Resource stats per live session (process-tree RSS, %CPU, process count, " +
        "top commands by RSS) under each row's `stats`. `true` = summary; " +
        "`\"full\"` adds every process. Same sampler as `session_list({stats})`; " +
        "see `session_stats` for the host-level view.",
    ),
    ...pageParamsShape,
  })
  type AgentSessionsListInput = z.infer<typeof agentSessionsListSchema>

  registerBuiltinTool<AgentSessionsListInput, SessionDescriptor[]>(server, {
    id: "agent_sessions_list",
    description: "List agent-CLI sessions tracked by the daemon. Equivalent to `session_list({kind: 'agent-cli'})`. " +
      "Each entry includes `kind`, `status`, age, etc. Use this when you only want " +
      "the agent-CLI subset. COMPACT BY DEFAULT: each entry is a slim projection " +
      "(id/kind/name/label/status/provisioning/command/cwd/model/busy/awaitingInput/blockedOn/" +
      "lastActivityAt/startedAt/exitCode/depth/parentSessionId/lastTurnErroredAt); " +
      "pass `full: true` " +
      "(or `compact: false`) for the complete, unprojected per-session record. " +
      "Pass `includeArchived: true` to also return archived sessions.",
    inputSchema: agentSessionsListSchema,
    handler: async (input) => {
      // Full list (includeArchived) for subtree correctness — see
      // session_list's docblock; archived rows are hidden below unless
      // the caller explicitly opts in.
      let rows = registry.list({ includeArchived: true })
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      if (!input.includeArchived) {
        rows = rows.filter(s => !s.archived)
      }
      const kind = input.kind ?? "agent-cli"
      if (kind !== "all") {
        rows = rows.filter(s => s.kind === kind)
      }
      if (input.status) {
        rows = rows.filter(s => s.status === input.status)
      } else if (input.onlyAlive) {
        rows = rows.filter(
          s => s.status === "running" || s.status === "starting",
        )
      }
      const statsDetail = statsDetailOf(input.stats)
      if (statsDetail) {
        rows = await withSessionStats(rows, registry.list({ includeArchived: true }), statsDetail)
      }
      return rows.map(redactSessionMounts)
    },
    transformers: [
      catchErrors(),
      paginated({
        project: compactAgentSessionItem,
        keyOf: s => s.id,
        maxLimit: 200,
        itemKey: "sessions",
      }),
    ],
  })

  // ── adapter_list ──────────────────────────────────────────────
  // Migrated onto the AIP contract layer (defineTool + implementTool +
  // toMcpTool) with the shared `paginated()` transformer. COMPACT BY
  // DEFAULT and the compact projection is BUDGET-SAFE: slug/name/version/
  // protocol + an `installed` flag + a `modelCount` summary — NOT the
  // model-id array, which runs to hundreds of ids per adapter and used
  // to push the whole listing past the MCP result cap (the response came
  // back as a `truncated` stub that clients misread as an empty list).
  // The full manifest echo (models/modelDetails/commands/modes) is the
  // `full: true` / `compact: false` opt-out — paginate it with limit/
  // cursor.
  const compactAdapterItem = (a: AdapterListEntry) => ({
    slug: a.slug,
    name: a.name,
    version: a.version,
    protocol: a.protocol,
    // Literal "is the package present on this host": "supported" = known to
    // the catalog but NOT installed; "available" (installed, setup/auth
    // pending), "unresolvable" (installed but import-broken, mid-rebuild),
    // "ready", and an absent status (older listers only listed installed
    // adapters) all count as installed.
    installed: a.status !== "supported",
    // The exact readiness status rides along so paging UI clients that only
    // ever see compact rows still render it (a UI that misbehaves when it
    // receives `available` AND `installed: true` would collapse both to
    // "ready" — surface `status` precisely instead).
    ...(a.status !== undefined ? { status: a.status } : {}),
    // Short picker hint (setup/auth remediation, rebuild notice). It can be
    // several SHORT sentences — still tiny next to the model array, and it
    // is what installable rows display as their description.
    ...(a.hint !== undefined ? { hint: a.hint } : {}),
    ...(a.deprecated ? { deprecated: a.deprecated } : {}),
    // Modes with their honest support status (id + status only; the
    // per-mode `description`/`spawn internals` stay `full: true` material).
    modes: a.modes.map(m => ({
      id: m.id,
      status: m.status,
      ...(m.status_note !== undefined ? { status_note: m.status_note } : {}),
    })),
    modelCount: a.models?.length ?? 0,
  })
  // `adapter_list` (legacy spelling) and `harness_list` (AIP-70 canonical
  // spelling) are the SAME listing over the SAME lister: one handler, one
  // projection, one paginated transformer. `adapter_list` keeps its exact
  // pre-#2313 schema (`adapter` only) for old clients; `harness_list` adds
  // the canonical `harness` name plus `adapter` as a compatibility alias.
  // A call naming BOTH with different values is a caller bug, not an
  // ambiguous preference — it fails closed rather than silently picking one.
  type AdapterListInput = { harness?: string; adapter?: string }
  const adapterListSchema = z.object({
    adapter: z
      .string()
      .optional()
      .describe("Keep only this adapter slug — lets a client fetch ONE adapter's detail."),
    ...pageParamsShape,
  })
  const harnessListSchema = z.object({
    harness: z
      .string()
      .optional()
      .describe("Keep only this harness slug — canonical spelling of `adapter`."),
    adapter: z
      .string()
      .optional()
      .describe("Legacy alias for `harness`; when both are given they must match."),
    ...pageParamsShape,
  })
  const listSlugFor = (tool: "adapter_list" | "harness_list", input: AdapterListInput): string | undefined => {
    if (input.harness !== undefined && input.adapter !== undefined && input.harness !== input.adapter) {
      throw new Error(
        `${tool}: received both harness="${input.harness}" and adapter="${input.adapter}" — ` +
          "when both are given they must name the same harness (omit one).",
      )
    }
    return input.harness ?? input.adapter
  }
  // `harness_list` wraps its rows under the canonical `harnesses` key and
  // mirrors them under the deprecated `adapters` key for old readers;
  // `adapter_list` keeps its `adapters` wrapper. Every old name used (the
  // tool itself, or an `adapter` argument) adds a dated warning.
  const registerAdapterListing = (id: "adapter_list" | "harness_list", description: string, inputSchema: z.ZodType<AdapterListInput>): void => {
    const canonical = id === "harness_list"
    registerBuiltinTool<AdapterListInput, AdapterListEntry[]>(server, {
      id,
      description,
      inputSchema,
      handler: async input => {
        if (!listAgentAdapters) {
          throw new Error(
            `${id} is not enabled: the daemon was started without ` +
              "an adapter lister. Wire `@agentproto/cli`'s " +
              "`listInstalledAdapters` via `createGateway({ listAgentAdapters })`.",
          )
        }
        const slug = listSlugFor(id, input)
        const adapters = await listAgentAdapters()
        return slug ? adapters.filter(a => a.slug === slug) : adapters
      },
      transformers: [
        catchErrors(),
        patchListResult<AdapterListInput>({
          ...(canonical ? { from: "harnesses", alias: "adapters" } : {}),
          warnings: input => [
            ...(canonical ? [] : [adapterDeprecation("adapter_list", "harness_list")]),
            ...(canonical && input.adapter !== undefined ? [adapterDeprecation("adapter", "harness")] : []),
          ],
        }),
        paginated({
          project: compactAdapterItem,
          keyOf: a => a.slug,
          maxLimit: 200,
          itemKey: canonical ? "harnesses" : "adapters",
        }),
      ],
    })
  }

  registerAdapterListing(
    "adapter_list",
    "Enumerate every agent CLI adapter installed on the host (claude-code, " +
      "hermes, aider, …). Returns slug + display name + version + protocol + " +
      "an `installed` flag + a `modelCount` summary so callers can let users " +
      "pick from the installed set instead of guessing. Use before " +
      "`agent_start` when the model doesn't already know what's available. " +
      "COMPACT BY DEFAULT (and sized to fit the MCP result budget): each " +
      "entry carries only `slug`, `name`, `version`, `protocol`, `installed`, " +
      "`status`, `hint`, `deprecated`, `modes`, `modelCount` — pass `full: true` " +
      "(or `compact: false`) for the full " +
      "manifest projection (model ids/details, commands/modes — hundreds of " +
      "KB; page through it with `limit`/`cursor`). Pass `adapter` to scope " +
      "the listing to one adapter before paging. DEPRECATED: use " +
      "`harness_list` (rows under `harnesses`); this name is removed in the " +
      "next major of @agentproto/runtime.",
    adapterListSchema,
  )
  registerAdapterListing(
    "harness_list",
    "Enumerate every agent CLI harness installed on the host (claude-code, " +
      "hermes, aider, …) — the canonical name for `adapter_list`, which it " +
      "behaves exactly like. Returns slug + display name + version + protocol + " +
      "an `installed` flag + a `modelCount` summary so callers can let users " +
      "pick from the installed set instead of guessing. Use before " +
      "`agent_start` when the model doesn't already know what's available. " +
      "COMPACT BY DEFAULT (and sized to fit the MCP result budget): each " +
      "entry carries only `slug`, `name`, `version`, `protocol`, `installed`, " +
      "`status`, `hint`, `deprecated`, `modes`, `modelCount` — pass `full: true` " +
      "(or `compact: false`) for the full " +
      "manifest projection (model ids/details, commands/modes — hundreds of " +
      "KB; page through it with `limit`/`cursor`). Rows come under " +
      "`harnesses` (`adapters` repeats them, deprecated). Pass `harness` (or " +
      "its deprecated alias `adapter`) to scope the listing to one harness before paging.",
    harnessListSchema,
  )

  // ── adapter_models ──────────────────────────────────────────────
  // Per-adapter model paging for clients that need ONE adapter's model list
  // but cannot ship the full detail in a single MCP result. `adapter_list`
  // with `adapter` + `full: true` returns the same rows, but a runaway model
  // list (opencode is ~700 ids) can still trip the result cap; this tool
  // pages the models themselves.
  type HarnessModelsInput = { harness?: string; adapter?: string; limit?: number; cursor?: string }
  const harnessModelsSchema = z.object({
    harness: z.string().optional().describe("Harness slug whose declared models to list."),
    adapter: z
      .string()
      .optional()
      .describe("Deprecated alias of `harness`; removed in the next major of @agentproto/runtime."),
    ...pageParamsShape,
  })
  const adapterModelsSchema = z.object({
    adapter: z.string().describe("Adapter slug whose declared models to list."),
    ...pageParamsShape,
  })
  const registerModelListing = (id: "adapter_models" | "harness_models", description: string, inputSchema: z.ZodType<HarnessModelsInput>): void => {
    const canonical = id === "harness_models"
    registerBuiltinTool<HarnessModelsInput, AdapterModelRow[]>(server, {
      id,
      description,
      inputSchema,
      handler: async input => {
        if (!listAgentAdapters) {
          throw new Error(
            `${id} is not enabled: the daemon was started without ` +
              "an adapter lister. Wire `@agentproto/cli`'s " +
              "`listInstalledAdapters` via `createGateway({ listAgentAdapters })`.",
          )
        }
        if (conflictingHarnessAlias(input)) {
          throw new Error(
            `${id}: received both harness="${input.harness}" and adapter="${input.adapter}": ` +
              "when both are given they must name the same harness (omit one).",
          )
        }
        const slug = input.harness ?? input.adapter
        if (!slug) throw new Error(`${id}: \`harness\` is required.`)
        const found = (await listAgentAdapters()).find(a => a.slug === slug)
        if (!found) {
          throw new Error(canonical
            ? `${id}: harness "${slug}" was not found.`
            : `${id}: adapter "${slug}" was not found.`)
        }
        const detailed = found.modelDetails
        if (detailed && detailed.length > 0) return detailed
        return (found.models ?? []).map(id => ({ id }))
      },
      transformers: [
        catchErrors(),
        patchListResult<HarnessModelsInput>({
          warnings: input => canonical
            ? (input.adapter !== undefined ? [adapterDeprecation("adapter", "harness")] : [])
            : [adapterDeprecation("adapter_models", "harness_models")],
        }),
        paginated({
          project: (row: AdapterModelRow) => row,
          keyOf: (row: AdapterModelRow) => row.id,
          // The page schema caps `limit` at 200; a higher ceiling was dead.
          maxLimit: 200,
          itemKey: "models",
        }),
      ],
    })
  }
  registerModelListing(
    "adapter_models",
    "List the models ONE agent CLI adapter declares, pageable with " +
      "`limit`/`cursor`. DEPRECATED: use `harness_models` (argument " +
      "`harness`); this name is removed in the next major of @agentproto/runtime.",
    adapterModelsSchema,
  )
  registerModelListing(
    "harness_models",
    "List the models ONE harness declares, pageable with `limit`/`cursor`. " +
      "Use this instead of `harness_list`'s `full: true` when you need a " +
      "single harness's model ids but the full manifest could exceed the MCP " +
      "result cap. Each row carries `id` and, when the manifest states them, " +
      "`provider`/`mode`. Canonical name of the deprecated `adapter_models`.",
    harnessModelsSchema,
  )

  // ── harness_capabilities ────────────────────────────────────────
  server.tool(
    "harness_capabilities",
    "Introspect what an installed agent CLI adapter can actually DO on this " +
      "host — where its credentials live, which billing providers it can " +
      "reach (and whether a credential is present for each, never the " +
      "credential value), how it discovers/reports its model list, whether " +
      "it can front an OpenAI/Anthropic-compatible endpoint, and how a " +
      "model/posture choice gets applied at spawn time. Complements " +
      "`adapter_list` (static manifest fields) with the live/parsed picture " +
      "from each adapter's own native config/creds store, falling back to a " +
      "manifest-only projection when no live discovery is available.",
    {
      adapter: z
        .string()
        .optional()
        .describe("Keep only this adapter slug. Omit for every installed adapter."),
    },
    async ({ adapter }) => {
      if (!listHarnessCapabilities) {
        return {
          content: [
            {
              type: "text",
              text:
                "harness_capabilities is not enabled — the daemon was started without " +
                "a capabilities lister. Wire `@agentproto/cli`'s harness-capabilities " +
                "lister via `createGateway({ listHarnessCapabilities })`.",
            },
          ],
          isError: true,
        }
      }
      try {
        const capabilities = await listHarnessCapabilities(adapter ? { adapter } : undefined)
        return {
          content: [{ type: "text", text: JSON.stringify({ capabilities }) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `harness_capabilities failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── harness_install / adapter_install ─────────────────────────
  // One handler, two names: `harness_install` is canonical, `adapter_install`
  // is the deprecated spelling and its result carries a dated warning.
  const registerInstall = (id: "adapter_install" | "harness_install", description: string): void => {
    const canonical = id === "harness_install"
    server.tool(
      id,
      description,
      {
        slug: z
          .string()
          .describe(canonical
            ? "Harness slug to install (e.g. `gemini-cli`, `claude-code`)."
            : "Adapter slug to install (e.g. `gemini-cli`, `claude-code`)."),
      },
      async ({ slug }) => {
        if (!installAgentAdapter) {
          return {
            content: [
              {
                type: "text",
                text:
                  `${id} is not enabled: the daemon was started without ` +
                  "an adapter installer. Wire `@agentproto/cli`'s " +
                  "`installAdapter` via `createGateway({ installAgentAdapter })`.",
              },
            ],
            isError: true,
          }
        }
        try {
          const result = await installAgentAdapter(slug)
          // A failed install is a real DOMAIN result the caller must read
          // (`ok:false` + `message`), NOT an MCP error: deliberately no
          // `isError` here so the structured result survives the client's
          // result-unwrapping (an isError result is turned into a thrown
          // string, discarding the payload). isError is reserved for the
          // "not enabled" / thrown-exception faults, below.
          const body = canonical
            ? result
            : { ...result, warnings: [adapterDeprecation("adapter_install", "harness_install")] }
          return {
            content: [{ type: "text", text: JSON.stringify(body) }],
          }
        } catch (err) {
          return {
            content: [
              {
                type: "text",
                text: `${id} failed: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          }
        }
      }
    )
  }
  registerInstall(
    "adapter_install",
    "Install an agent CLI adapter (harness) by slug. DEPRECATED: use " +
      "`harness_install` (same argument, same result); this name is removed " +
      "in the next major of @agentproto/runtime.",
  )
  registerInstall(
    "harness_install",
    "Install a harness (agent CLI) by slug that `harness_list` " +
      "reports as not-yet-`ready`: both acp-catalog CLIs (`npm i -g " +
      "<package>`, e.g. gemini-cli) and first-party workspace harnesses " +
      "(the manifest install pipeline). Returns the outcome + the harness's " +
      "re-read status so a UI can refresh a row. Ordinary install failures " +
      "come back as `ok:false` (not an error), so call it and read the result. " +
      "Canonical name of the deprecated `adapter_install`.",
  )

  // ── catalog_models ────────────────────────────────────────────
  // Migrated onto the AIP contract layer (defineTool + implementTool +
  // toMcpTool) with the shared `paginated()` transformer. Rows are the
  // per-route FLATTENING the paginated branch always used (vendor +
  // product carried on each, every CatalogRoute field intact), COMPACT
  // BY DEFAULT: routing fields + small booleans only. `full: true` (or
  // `compact: false`) returns the complete per-route record (baseUrl/
  // pricing/contextWindow/maxOutput/eligibleProfiles/adapterModes/
  // adapters).
  const compactCatalogRouteItem = (
    e: { vendor: string; product: string } & CatalogRoute,
  ) => ({
    vendor: e.vendor,
    product: e.product,
    route: e.route,
    ref: e.ref,
    runnable: e.runnable,
    curated: e.curated,
    multiModel: e.multiModel,
    // The route-presence ids UI pickers need WITHOUT full rows (the #2143
    // follow-up): a client that pages COMPACT rows can only resolve "which
    // wallet can bill this route" and "which harnesses serve it" when the
    // projection carries these ids. Ids only — profile ids, adapter slugs,
    // mode ids — still budget-safe next to the dropped pricing/baseUrl.
    eligibleProfiles: e.eligibleProfiles,
    adapters: e.adapters,
    adapterModes: e.adapterModes,
  })
  const catalogModelsSchema = z.object({
    harness: z.string().optional().describe("Keep only routes reachable via this harness slug."),
    adapter: z
      .string()
      .optional()
      .describe("Deprecated alias of `harness`; removed in the next major of @agentproto/runtime."),
    vendor: z.string().optional().describe("Keep only this vendor's entry."),
    route: z.string().optional().describe("Keep only routes with this route id."),
    runnableOnly: mcpBool.optional().describe("Drop every route with runnable:false."),
    ...pageParamsShape,
  })
  type CatalogModelsInput = z.infer<typeof catalogModelsSchema>

  registerBuiltinTool<CatalogModelsInput, Array<{ vendor: string; product: string } & CatalogRoute>>(server, {
    id: "catalog_models",
    description: "Read-only vendor/product/route catalog (SPEC §5) — every model this " +
      "host can reach, widened beyond any one adapter's model list via " +
      "OpenRouter/Requesty/HuggingFace routing, with a profile-aware " +
      "`runnable` flag per route. Use before `agent_start` to see what's " +
      "actually spawnable given the auth profiles configured on this host. " +
      "Returns one FLATTENED row per route (vendor/product carried on each), " +
      "COMPACT BY DEFAULT: vendor/product/route/ref/runnable/curated/" +
      "multiModel + the eligibleProfiles/adapterModes/adapters ids so a " +
      "compact-row client can still resolve the billing wallet and serving " +
      "harnesses — pass `full: true` (or `compact: false`) for the " +
      "complete per-route record (pricing, contextWindow, maxOutput, " +
      "eligibleProfiles, adapterModes, adapters, baseUrl).",
    inputSchema: catalogModelsSchema,
    handler: async (input) => {
      if (!listCatalogModels) {
        throw new Error(
          "catalog_models is not enabled — the daemon was started without " +
            "a catalog lister. Wire `buildCatalogModels` via " +
            "`createGateway({ listCatalogModels })`.",
        )
      }
      const harness = input.harness ?? input.adapter
      const catalog = await listCatalogModels({
        ...(harness ? { adapter: harness } : {}),
        ...(input.vendor ? { vendor: input.vendor } : {}),
        ...(input.route ? { route: input.route } : {}),
        ...(input.runnableOnly ? { runnableOnly: true } : {}),
      })
      // Flatten the nested vendor/product tree to per-route entries — the
      // cursor's decoded `i` is the offset over this filtered array (no
      // stable keyset in the catalog; same semantics as PR-3).
      return catalog.vendors.flatMap(v =>
        v.products.flatMap(p =>
          p.routes.map(r => ({ vendor: v.vendor, product: p.product, ...r })),
        ),
      )
    },
    transformers: [
      catchErrors(),
      patchListResult<CatalogModelsInput>({
        warnings: input => (input.adapter !== undefined ? [adapterDeprecation("adapter", "harness")] : []),
      }),
      paginated({
        project: compactCatalogRouteItem,
        maxLimit: 200,
        itemKey: "routes",
      }),
    ],
  })

  // ── catalog_provider_models ───────────────────────────────────
  // Migrated onto the AIP contract layer (defineTool + implementTool +
  // toMcpTool) with the shared `paginated()` transformer. COMPACT BY
  // DEFAULT: id/kind/label/route per row (all a picker renders);
  // pricing/addedAt stay behind `full: true`.
  const compactProviderModelItem = (m: CatalogProviderModel) => ({
    id: m.id,
    kind: m.kind,
    label: m.label,
    route: m.route,
  })
  const catalogProviderModelsSchema = z.object({
    endpoint: z
      .string()
      .optional()
      .describe("Provider / billing endpoint to enumerate (anthropic, openai, openrouter, replicate, …)."),
    route: z
      .string()
      .optional()
      .describe("Synonym for endpoint (takes precedence when both are given)."),
    ...pageParamsShape,
  })
  type CatalogProviderModelsInput = z.infer<typeof catalogProviderModelsSchema>

  registerBuiltinTool<CatalogProviderModelsInput, CatalogProviderModel[]>(server, {
    id: "catalog_provider_models",
    description: "Read-only EXHAUSTIVE model list for ONE provider (AIP-45 launch-menu " +
      '"+" picker) — every model `endpoint`/`route` can serve, straight from ' +
      "the static catalog. Deliberately separate from `catalog_models`: that " +
      "tool is the lean spawn catalog (curated pairs widened through routers, " +
      "profile-aware `runnable`); THIS is the full provider surface the picker " +
      "browses before any adapter/profile is chosen, so it takes no host " +
      "state. An unknown/empty provider returns an empty list, never an error. " +
      "Large providers (openrouter is thousands) — paginate with `limit`/" +
      "`cursor`. COMPACT BY DEFAULT: id/kind/label/route per row; `full: true` " +
      "(or `compact: false`) adds pricing/addedAt.",
    inputSchema: catalogProviderModelsSchema,
    handler: async (input) => {
      // Never throws: an unknown provider is a valid empty answer
      // (buildCatalogProviderModels guarantees `{ models: [] }`); any
      // residual throw is defence-in-depth handled by `catchErrors()`.
      const result = buildCatalogProviderModels({
        ...(input.endpoint ? { endpoint: input.endpoint } : {}),
        ...(input.route ? { route: input.route } : {}),
      })
      return result.models
    },
    transformers: [
      catchErrors(),
      paginated({
        project: compactProviderModelItem,
        keyOf: m => m.id,
        maxLimit: 200,
        itemKey: "models",
      }),
    ],
  })

  // ── role_list ─────────────────────────────────────────────────
  // Migrated onto the AIP contract layer (defineTool + implementTool +
  // toMcpTool) with the shared `paginated()` transformer. The handler
  // already projects each role to the compact row this tool exists to
  // surface (name/level/delegation/spawnable — spawnable is the point
  // of the tool, plus the declared `delegatesTo`), so the compact
  // projection is that row verbatim and `full: true` is a no-op.
  interface RoleListRow {
    name: string
    level: number
    delegation: string
    spawnable: string[]
    delegatesTo?: string[]
  }
  const compactRoleItem = (r: RoleListRow): RoleListRow => r
  const roleListSchema = z.object({
    ...pageParamsShape,
  })
  type RoleListInput = z.infer<typeof roleListSchema>

  registerBuiltinTool<RoleListInput, RoleListRow[]>(server, {
    id: "role_list",
    description: "Enumerate every spawn-time role known to the daemon — the two " +
      "built-ins (executor, supervisor) plus any custom role installed as " +
      "a role pack. Read-only: pure visibility into the same registry " +
      "`agent_start`'s `role` field and privilege-lattice spawn gate use — " +
      "this tool never itself grants or denies a spawn. Use before " +
      "`agent_start` with `orchestrator` to discover which roles this " +
      "session may in turn spawn. Each row is already the compact view " +
      "(name/level/delegation/spawnable); it also carries `delegatesTo`, " +
      "the agents the role declares it may spawn, which the delegation " +
      "gate (`defaults.spawn.delegationGate`) evaluates.",
    inputSchema: roleListSchema,
    handler: async () => {
      const registry = loadRoleRegistry ? await loadRoleRegistry() : await loadDefaultRoleRegistry()
      return listRoles(registry).map<RoleListRow>(role => ({
        name: role.name,
        level: role.level,
        delegation: role.toolPolicy.delegation,
        spawnable: spawnableRolesFor(role, registry).map(child => child.name),
        ...(role.delegatesTo !== undefined ? { delegatesTo: [...role.delegatesTo] } : {}),
      }))
    },
    transformers: [
      catchErrors(),
      paginated({
        project: compactRoleItem,
        keyOf: r => r.name,
        maxLimit: 200,
        itemKey: "roles",
      }),
    ],
  })
}

export interface ExportSessionOps {
  registry: SessionsRegistry
  /**
   * Override the export function — primarily for testing so callers can inject
   * a stub without needing real JSONL / SQLite fixtures.
   */
  exportFn?: (input: ExportAgentSessionInput) => Promise<ExportAgentSessionResult>
}

/**
 * Register the `agent_export` MCP tool.
 *
 * Wraps `exportAgentSession` from transcript-export.ts. Resolves the session
 * descriptor via the registry (same registry-access pattern as `summarize_session`)
 * then delegates to the per-adapter exporter (claude-code JSONL / hermes SQLite).
 * Returns the rendered transcript as a text content block.
 */
export function registerExportSessionTool(server: McpServer, ops: ExportSessionOps): void {
  const doExport = ops.exportFn ?? exportAgentSession
  server.tool(
    "agent_export",
    "Export a clean, human-readable transcript of an agent session. " +
      "Prefers the source the adapter already persists (claude-code: JSONL in " +
      "~/.claude/projects/; hermes: state.db in ~/.hermes/), falling back to " +
      "agentproto's own daemon-captured events.jsonl for every other adapter " +
      "(or once the native store is unreadable). Returns markdown (default) or " +
      "JSON. Works on stopped and running sessions alike. Use after a long " +
      "agent run to review the full conversation without the ANSI noise of the " +
      "ring buffer.",
    {
      sessionId: z
        .string()
        .optional()
        .describe(
          "agentproto session id (sess_xxx), adapter-native id, or session name. " +
            "Accepts either `sessionId` or its alias `id`.",
        ),
      id: sessionIdAliasField,
      harness: z.string().optional().describe(
        "Override harness slug (e.g. 'claude-code', 'hermes') when the session " +
          "is not in the registry. Required when passing a raw harness-native id."
      ),
      adapter: z.string().optional().describe(
        "Deprecated alias of `harness`; removed in the next major of @agentproto/runtime."
      ),
      cwd: z.string().optional().describe(
        "Override cwd (absolute path) — required for claude-code when the session " +
          "is not in the registry (used to locate the JSONL file)."
      ),
      format: z.enum(["markdown", "json"]).optional().describe(
        "Output format. `markdown` (default) renders a human-friendly transcript " +
          "with a metadata table and role-labelled messages; `json` returns the raw " +
          "ExportedSession object for programmatic processing."
      ),
      source: z.enum(["auto", "native", "daemon"]).optional().describe(
        "Which backend to read from. `auto` (default) prefers the adapter's own " +
          "native store (claude-code JSONL / hermes SQLite) and falls back to " +
          "agentproto's own events.jsonl capture when there isn't one; `native` / " +
          "`daemon` force one and surface its own error instead of falling back."
      ),
    },
    async input => {
      const sessionId = resolveSessionIdArg(input)
      if (!sessionId) return missingSessionIdError("agent_export")
      const result = await doExport({
        sessionId,
        registry: ops.registry,
        ...((input.harness ?? input.adapter) ? { adapter: input.harness ?? input.adapter } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.format ? { format: input.format } : {}),
        ...(input.source ? { source: input.source } : {}),
      })
      const isError = result.content.startsWith("Error:")
      return {
        content: [
          { type: "text" as const, text: result.content },
          ...(input.adapter !== undefined
            ? [{ type: "text" as const, text: `warning: agent_export: ${adapterDeprecation("adapter", "harness")}` }]
            : []),
        ],
        ...(isError ? { isError: true as const } : {}),
      }
    },
  )
}

/**
 * Compute the set of session ids in the subtree rooted at `rootId` —
 * the root itself plus every descendant reachable through the
 * `parentSessionId` chain (orchestrator WP4). Used to scope
 * `list`/`kill` on the scoped sub-gateway so a child orchestrator only
 * ever sees/affects the sessions it (transitively) spawned, never the
 * whole daemon. Returns an empty set when `rootId` is undefined (an
 * unbound scope sees nothing — safe default).
 *
 * Shared between agent-tools.ts and session-tools.ts; declared here so
 * both modules can use it without an extra util file for this PR.
 */
export function collectSubtree(
  rootId: string | undefined,
  all: readonly import("./sessions/sessions.js").SessionDescriptor[],
): Set<string> {
  const result = new Set<string>()
  if (!rootId) return result
  const childrenOf = new Map<string, string[]>()
  for (const s of all) {
    if (!s.parentSessionId) continue
    const arr = childrenOf.get(s.parentSessionId)
    if (arr) arr.push(s.id)
    else childrenOf.set(s.parentSessionId, [s.id])
  }
  const queue = [rootId]
  result.add(rootId)
  while (queue.length > 0) {
    const id = queue.shift() as string
    for (const child of childrenOf.get(id) ?? []) {
      if (!result.has(child)) {
        result.add(child)
        queue.push(child)
      }
    }
  }
  return result
}
