/**
 * MCP tools that expose the sessions registry to agents connected to
 * the daemon. This module is now a FACADE over the agent-session,
 * terminal-session, session-tree, and MCP-import tool families.
 *
 * The agent-family tools live in `agent-tools.ts` and are imported here
 * so existing callers of `registerSessionTools` continue to work
 * unchanged.
 *
 * Lets a remote operator (Mastra agent in cloud Acme,
 * Claude Code as a sub-agent, …) spawn + drive agent CLIs on the
 * user's machine through the same MCP connection they already use
 * for fs/exec.
 */

import { agentprotoHome } from "./agentproto-home.js"
import { readGhJournal } from "./gh-call-journal.js"
import { describeDesktopRows, type DesktopRowInfo } from "./desktop-row-info.js"
import type { DesktopListOptions } from "./desktop-conversations.js"
import { resolveTerminalAccess } from "./terminal-access.js"
import { addReviewWorktree, ownerRepoOfReviewWorktree, removeReviewWorktrees } from "./review-worktree.js"
import { mcpServerMountsOverrideSchema } from "./agent-start-schema.js"
import type { ReviewRunner } from "./review-runner.js"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

/** `callTimeoutMs` of `mcp_import`: same bounds as the REST route, out of range is rejected (not clamped). */
export const callTimeoutMsSchema = z
  .number()
  .int()
  .min(MIN_CALL_TIMEOUT_MS)
  .max(MAX_CALL_TIMEOUT_MS)
  .nullable()
  .optional()
  .describe(
    `Optional per-call timeout for this import's tool calls, in ms (integer, ${MIN_CALL_TIMEOUT_MS}..${MAX_CALL_TIMEOUT_MS}; ` +
      "out of range is rejected). Default: the MCP SDK's 60 s. A " +
      "re-import without this field keeps the existing value; `null` " +
      "clears it back to the default."
  )
import type { QueuedPromptView, SessionDescriptor, SessionsRegistry } from "./sessions/types.js"
import { applyBracketedPasteWrap } from "./session-terminal-output.js"
import { resolveSessionLabels, SessionLabelsInputError, sessionLabelsInputShape } from "./session-labels.js"
import { getSlug } from "./sessions/contract.js"
import { launchedByOf, launchedByText } from "./launched-by.js"
import { canonicalOperatorRef, operatorDigestStale } from "./session-operator.js"
import type { SpawnDefaultsConfig } from "./spawn-defaults.js"
import {
  registerAgentTools,
  registerExportSessionTool,
  collectSubtree,
  stripAnsi,
} from "./agent-tools.js"
import { effectiveCallerSessionId } from "./session-owner.js"
import { SELF_COMMAND_MAX_ARGS, planSelfCommand } from "./session-self-command.js"
import { HANDOFF_CONTEXT_MODES, HandoffError, performSessionHandoff } from "./session-handoff.js"
import { SESSION_SCREENCAST_NO_FRAME_MESSAGE, type SessionScreencastReader } from "./browser/session-screencast.js"
import { checkDrive } from "./drive-gate.js"
import { registerLineageTools } from "./lineage-tools.js"
import type { RegisterAgentToolsOptions } from "./agent-tools.js"
import { discoverMcps } from "./mcp-discovery.js"
import type { DiscoveredMcp } from "./mcp-discovery.js"
import {
  decideRestartStrategy,
  augmentWithFsResume,
  describeResumePath,
  probeNativeTranscript,
  tokenizeCommand,
  RESUME_STRATEGIES,
} from "./resume-strategies.js"
import {
  restartAgentSession,
  tryRestartInPlace,
  resolveResumeAuth,
  RestartOverrideError,
  SessionRestartError,
  sessionRestartErrorPayload,
  sessionRestartErrorStatus,
  type RestartOverrides,
} from "./session-restart-core.js"
import type { CronScheduler } from "./cron-scheduler.js"
import {
  loadImportedMcps,
  saveImportedMcps,
  withImportsLock,
  addImportWithSecrets,
  removeImport,
  sessionsUsingMcpImport,
  MIN_CALL_TIMEOUT_MS,
  MAX_CALL_TIMEOUT_MS,
  type ImportedMcpEntry,
} from "./mcp-imports.js"
import {
  loadImportedSkills,
  importSkill,
  removeImportedSkill,
  resyncImportedSkill,
  NAME_PATTERN,
  type ImportedSkillEntry,
} from "./skill-imports.js"
import { getMcpCredentialDeps } from "./mcp-credential-deps.js"
import { loadConfig } from "./config.js"
import {
  loadBundles,
  createBundle,
  updateBundle,
  deleteBundle,
  danglingImports,
  effectiveBundles,
  BundleValidationError,
  type Bundle,
} from "./bundles.js"
import type { McpProxyRegistry, ProxyToolDescriptor } from "./mcp-proxy.js"
import { computeCapabilitiesInventory } from "./capabilities-inventory.js"
import { projectSessionUsage } from "./accounts/usage.js"
import { rollupSessionSubtree } from "./accounts/usage-subtree.js"
import { parseWindow, rollupUsage } from "./accounts/usage-rollup.js"
import { sharedEgressMeter } from "./egress-meter.js"
import { buildSessionReportFromRegistry } from "./session-report-service.js"
import {
  computeContextContinuityStatus,
  computeContextPct,
  withContextPolicy,
} from "./context-continuity.js"
import { buildSessionCapabilities } from "./session-capabilities.js"
import type { McpObservationStore } from "./mcp-session-observer.js"
import { buildContextCheckpoint, persistCheckpoint, renderCheckpointPrompt } from "./context-checkpoint.js"
import { ContinueFreshSpawnError, continueAgentSessionFresh } from "./session-continue-fresh.js"
import { SessionMigrateError, migrateSandboxSession, summarizeMigration } from "./session-migrate.js"
import { createCheckpointSources } from "./checkpoint-extract.js"
import { readSandboxLedger } from "./sandbox/ledger.js"
import { liveSessionBoxIds, runSandboxOrphanGcPass } from "./sandbox/orphan-gc.js"
import type { SandboxGcProviderHandle } from "./sandbox/gc.js"
import { collectSandboxInventory } from "./sandbox/inventory.js"
import {
  DEFAULT_SANDBOX_GC_PROVIDER_SLUGS,
  DEFAULT_SANDBOX_PROVIDER_SLUGS,
  makeSandboxCredsStore,
  makeSandboxResolver,
} from "./sandbox/adapters.js"
import type { TaskLedger } from "./task-ledger.js"
import { continueInterruptedSessions } from "./continue-interrupted.js"
import {
  compactOutcome,
  OUTCOME_SUMMARY_MAX,
  readLastAssistantTextSync,
  sanitizeOutcomeDetail,
  trimOutcomeText,
  type OutcomeBy,
  type OutcomeDetail,
  type SessionOutcomeCompact,
} from "./session-outcome.js"
import { outcomeDetailShape } from "./outcome-detail-schema.js"
import { processTreeRss } from "./host/process-memory.js"
import {
  applySessionListFilters,
  collapseLineageChains,
  isReviewOrWorkflowSession,
  pickSessionListFilters,
  toList,
  sessionListFilterShape,
  sortNewestActivityFirst,
} from "./session-list-filters.js"
import { coldSessionRows, coldSessionDescriptor } from "./session-cold-list.js"
import { sessionEventsPath } from "./transcript-writer.js"
import {
  buildTranscriptChain,
  clampExcerptChars,
  clampMaxResults,
  clampTotalChars,
  readTranscriptFile,
  searchTranscriptFile,
  type TranscriptExcerpt,
  type TranscriptHit,
} from "./transcript-search.js"
import {
  INDEX_DEFAULT_LIMIT,
  buildSessionRecap,
  indexEntryFromDescriptor,
  matchesSessionQuery,
  readSessionIndex,
} from "./session-index.js"
import {
  buildLabeledStatsReport,
  statsDetailOf,
  statsParamSchema,
  withSessionStats,
  type ProcessStatsService,
} from "./host/process-stats.js"
import { getHostLoadService, type HostLoadReport, type HostLoadService } from "./host/load.js"
import {
  planSessionWrapup,
  type SessionWrapupClass,
  type SessionWrapupEntry,
  type SessionWrapupSignals,
} from "./session-wrapup.js"
import {
  buildSessionEvidence,
  readLastMessageTimesSync,
  readRecentToolCallRecordsSync,
  readRecentTurnsSync,
  summarizeToolCalls,
} from "./session-evidence.js"
import { judgeSessionWithJev, resolveJevApiKey, resolveJevConfig } from "./jev-client.js"
import type { SpawnAgentSessionDeps } from "./session-spawn.js"
import {
  collectSessionSnapshots,
  enrichRollupWithAccountCredits,
  enrichRollupWithProviderQuota,
} from "./accounts/usage-rollup-service.js"
import { withToolSubset } from "./tool-subset.js"
import { pageParamsShape } from "./tool-envelope.js"
import { catchErrors, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import type { OrchestratorScope } from "./orchestrator-gateway.js"
import type { WebhookNotifier } from "./webhook-notifier.js"
import type {
  AgentAdapterResolver,
  AgentAdapterLister,
  AgentAdapterInstaller,
  CatalogModelsLister,
  AdapterCapabilitiesLister,
} from "./http-adapter-types.js"
import type { SandboxProviderResolver } from "./sandbox/adapters.js"
import {
  loadWorkspacesConfig,
  findWorkspace,
  findWorkspaceByPath,
  getActiveWorkspace,
} from "./workspaces-config.js"
import {
  resolveWorktreeQueryRoot,
  sessionWorktreeScope,
  type WorktreeStatusLister,
  type WorktreeStatusView,
} from "./worktree-status.js"
import { livingSessionCwds, parseExpectedPlan, type WorktreeGcRunner } from "./worktree-gc.js"
import { worktreeGcJobs, worktreeGcBackgroundView } from "./worktree-gc-jobs.js"
import {
  createBackgroundJobRegistry,
  timedOutWaiting,
  type BackgroundJob,
} from "./background-jobs.js"
import {
  BRANCH_GC_PAGE_MAX,
  branchGcReply,
  decodeBranchGcCursor,
  sliceBranchGcResult,
  summarizeBranchGcApply,
  withBranchGcApplySummary,
  type BranchGcReplyInput,
  type BranchGcResultSliceInput,
  type BranchGcResult,
  type BranchGcRunInput,
  type BranchGcRunner,
  type BranchGcVerdictRecorder,
  type BranchGcVerdictReader,
  type BranchGcRestorer,
} from "./branch-gc.js"
import {
  summarizeSandboxCheckpointGcApply,
  summarizeSandboxCheckpointGcPlan,
  withSandboxCheckpointGcApplySummary,
  type SandboxCheckpointGcResult,
  type SandboxCheckpointGcRunInput,
  type SandboxCheckpointGcRunner,
} from "./sandbox/checkpoint-gc.js"
import { basename, join } from "node:path"
import {
  ALLOWLIST_REL,
  TERMINAL_GATE_ENV,
  isCommandAllowed,
  loadAllowlistEntries,
  loadTerminalGateMode,
} from "./command-allowlist.js"
import { archivedInclusiveRegistry, resolveSessionRef, sessionRefSchema } from "./session-ref.js"
import { adapterDeprecation } from "./harness-alias.js"
import { publicSessionDescriptor } from "./session-descriptor-public.js"

/** Re-exported from agent-tools.ts for backwards compatibility. */
export { stripAnsi } from "./agent-tools.js"

/**
 * A session-addressing input: any of the three frozen keys
 * (`sessionId`/`idOrName`/`slug`), plus the legacy `id` alias some tools
 * carry. Values are `unknown` because a `...sessionRefSchema(z)` spread
 * infers them loosely in some `z.infer` paths; the helpers below coerce.
 */
type SessionRefInput = {
  sessionId?: unknown
  idOrName?: unknown
  slug?: unknown
  id?: unknown
}

/** Narrow one addressing key to a string, if it is one. */
function refString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

/** The caller-supplied handle, for error text — whichever spelled key it used. */
function sessionRefQuery(input: SessionRefInput): string {
  return (
    refString(input.sessionId) ??
    refString(input.idOrName) ??
    refString(input.slug) ??
    refString(input.id) ??
    ""
  )
}

/**
 * Resolve any of `sessionId`/`idOrName`/`slug` (and the legacy `id` alias) to
 * a session descriptor via the ONE shared resolver, or `undefined` when the
 * ref is absent/unknown. Replaces the old `registry.findByIdOrName(...)`
 * call sites so every session-addressing tool accepts all three keys.
 */
function resolveSessionDesc(
  registry: Pick<SessionsRegistry, "get" | "list">,
  input: SessionRefInput,
): SessionDescriptor | undefined {
  const sessionId = refString(input.sessionId) ?? refString(input.id)
  const idOrName = refString(input.idOrName)
  const slug = refString(input.slug)
  const resolved = resolveSessionRef(archivedInclusiveRegistry(registry), {
    ...(sessionId ? { sessionId } : {}),
    ...(idOrName ? { idOrName } : {}),
    ...(slug ? { slug } : {}),
  })
  return resolved.ok ? registry.get(resolved.id) : undefined
}

/**
 * One node in the session-tree output (WP5). Mirrors the descriptor
 * fields most useful for observability + recursion, plus a `children`
 * array so consumers can walk the tree without building the index
 * themselves, and an `isOrchestrator` flag that's true when the
 * session spawned at least one child (i.e. any session carries its id
 * as `parentSessionId`).
 */
export interface SessionTreeNode {
  id: string
  label?: string
  status: string
  currentPhase?: import("./sessions.js").SessionCurrentPhase
  secondsSinceLastActivity?: number
  toolCallsThisTurn?: number
  depth: number
  /** @deprecated Read `harness`; removed in the next major of @agentproto/runtime. */
  adapterSlug?: string
  /** Canonical harness slug (always set when `adapterSlug` is). */
  harness?: string
  parentSessionId?: string
  /** Source label this session was spawned from ("claude-code", "vscode",
   *  "cron", …) — the descriptor's `origin`. Present on every node, but it's
   *  the ROOT nodes (client-launched sessions) whose origin is the meaningful
   *  grouping key; see `groupRootsByOrigin`. */
  origin?: string
  /** Set when this session was spawned by `session_continue_fresh` — the
   *  source session's id. A DIFFERENT lineage edge than `parentSessionId`/
   *  the tree nesting itself (a continue-fresh spawn nests under the
   *  source's own parent, as a sibling, not a child of the source), so a
   *  consumer wanting to draw the checkpoint-handoff link needs this field
   *  in addition to the tree shape. See `SessionDescriptor.continuedFrom`
   *  and its `handoff` field (full record only, via `session_list full:true`)
   *  for the harness the checkpoint moved from/to. */
  continuedFrom?: string
  /** Separate continue-fresh / revival lineage generation — see
   *  `SessionDescriptor.continuationGeneration` (absent on a base row). */
  continuationGeneration?: number
  /** Workspace slug this session belongs to — copied from the descriptor.
   *  Absent when the descriptor has none. */
  workspaceSlug?: string
  /** Absolute worktree path this session runs in, when it runs in one —
   *  copied from the descriptor. The grouping key behind the synthetic
   *  `reviews · <worktree>` node (see {@link groupNoiseRoots}): two review
   *  lanes in the same checkout belong under one parent, two lanes in
   *  different checkouts do not. */
  worktreePath?: string
  /** True on the synthetic parent node {@link groupNoiseRoots} inserts —
   *  NOT a session: it has no descriptor, cannot be focused, prompted or
   *  killed, and exists purely so a listing can collapse a pile of review
   *  lanes into one row. Consumers that render nodes as actionable must
   *  skip these (render them as a header instead). */
  synthetic?: boolean
  isOrchestrator: boolean
  /** Latest 3 reviews this session requested (`review_run`'s
   *  `requesterSessionId`, default the caller), newest first — settled
   *  attestations from the ledger plus any still-`running`/`cancelled` run
   *  this daemon process has seen (see `ReviewRunner.list()`). Present only
   *  on a node that has requested at least one review. */
  reviews?: ReviewBadge[]
  children: SessionTreeNode[]
}

/** One `session_tree` review badge — see `SessionTreeNode.reviews`. `range`
 *  is `<base7>..<head7>` (short shas); a run with no resolved range yet
 *  omits it rather than showing a misleading placeholder. */
export interface ReviewBadge {
  runId: string
  verdict: "pass" | "block" | "incomplete" | "running" | "cancelled"
  binding: string
  range?: string
  at: string
}

/** The stable bucket key for a root with no `origin` on its descriptor (a
 *  client that connected without announcing a `clientInfo`, or an in-repo
 *  spawn that set none). Kept explicit so the grouped view never drops roots
 *  into an unlabeled void. */
export const UNKNOWN_ORIGIN = "unknown"

/**
 * One origin bucket: the source label and the root session subtrees launched
 * from it. Built by {@link groupRootsByOrigin} for the "group my sessions by
 * where they came from" view (claude-code desktop vs vscode extension vs
 * cron), which flat `parentSessionId` nesting can't express — a human-launched
 * root has no agent parent to nest under, so origin is its only cluster key.
 */
export interface OriginGroup {
  origin: string
  sessions: SessionTreeNode[]
}

/**
 * Group already-built tree ROOTS by their `origin`, preserving each root's
 * nested `children` untouched. Only top-level roots are bucketed — a child
 * keeps nesting under its real parent regardless of its own origin. Buckets
 * are ordered by first appearance (roots arrive pre-sorted by `startedAt`);
 * within a bucket, root order is preserved. Roots with no origin fall into the
 * `UNKNOWN_ORIGIN` bucket rather than being dropped.
 */
export function groupRootsByOrigin(
  roots: readonly SessionTreeNode[],
): OriginGroup[] {
  const order: string[] = []
  const byOrigin = new Map<string, SessionTreeNode[]>()
  for (const root of roots) {
    const key = root.origin ?? UNKNOWN_ORIGIN
    const bucket = byOrigin.get(key)
    if (bucket) bucket.push(root)
    else {
      byOrigin.set(key, [root])
      order.push(key)
    }
  }
  return order.map(origin => ({ origin, sessions: byOrigin.get(origin)! }))
}

/** How many review-lane / workflow-stage roots a group needs before it is
 *  worth a synthetic parent. One lone lane reads better flat than wrapped
 *  in a single-child folder. */
export const NOISE_GROUP_MIN = 2

/** Label for the synthetic parent of one noise bucket. */
export const noiseGroupLabel = (key: string): string => `reviews · ${key}`

/**
 * Collapse review-lane / workflow-stage ROOTS under one synthetic parent
 * per checkout — the "Gate reviews / Crons / Tasks" shape the desktop
 * already applies client-side, now at the source so every listing agrees.
 *
 * A daemon left running accumulates dozens of `review:*` / `wf:*` roots,
 * one per gate review or workflow stage, and a flat tree of them buries the
 * handful of sessions a human actually launched. Only ROOTS are grouped —
 * a lane nested under a real orchestrator parent keeps its place — and only
 * roots the descriptor marks review/workflow (`isReviewOrWorkflowSession`),
 * so an ended one-shot command run is not swallowed into a "reviews" node.
 *
 * Bucket key: the basename of `worktreePath` when the session runs in a
 * provisioned worktree, else its `workspaceSlug`, else `default`. The node
 * is inserted where its FIRST member sat (so the group keeps the oldest
 * member's position), is flagged `synthetic: true` and is never focusable —
 * see `SessionTreeNode.synthetic`. A bucket with fewer than
 * {@link NOISE_GROUP_MIN} members is left ungrouped.
 *
 * Pure: nodes are shared, never cloned, so review badges and children stay
 * attached exactly as built.
 */
export function groupNoiseRoots(roots: readonly SessionTreeNode[]): SessionTreeNode[] {
  const keyOf = (node: SessionTreeNode): string => {
    if (node.worktreePath) return basename(node.worktreePath)
    return node.workspaceSlug ?? "default"
  }
  const membersByGroup = new Map<string, SessionTreeNode[]>()
  const qualifies = (node: SessionTreeNode): boolean =>
    node.synthetic !== true && isReviewOrWorkflowSession({ label: node.label, origin: node.origin })
  for (const root of roots) {
    if (!qualifies(root)) continue
    const key = keyOf(root)
    const bucket = membersByGroup.get(key)
    if (bucket) bucket.push(root)
    else membersByGroup.set(key, [root])
  }
  // Drop buckets too small to be worth a folder.
  for (const [key, members] of membersByGroup) {
    if (members.length < NOISE_GROUP_MIN) membersByGroup.delete(key)
  }
  if (membersByGroup.size === 0) return [...roots]

  const memberSet = new Set<SessionTreeNode>()
  const groupOf = new Map<SessionTreeNode, SessionTreeNode>()
  for (const [key, members] of membersByGroup) {
    const group: SessionTreeNode = {
      id: `reviews:${key}`,
      label: noiseGroupLabel(key),
      status: "exited",
      depth: 0,
      origin: "review",
      synthetic: true,
      isOrchestrator: true,
      children: members,
    }
    for (const member of members) {
      memberSet.add(member)
      groupOf.set(member, group)
    }
  }
  const out: SessionTreeNode[] = []
  for (const root of roots) {
    if (memberSet.has(root)) {
      const group = groupOf.get(root)!
      if (out[out.length - 1] !== group) out.push(group)
      continue
    }
    out.push(root)
  }
  return out
}

/** Resolve `session_tree`'s `reviews` badges for a set of visible session
 * ids in ONE ledger lookup (the index-backed `requesterSessionIds` filter,
 * never a per-node query) plus the in-process `ReviewRunner.list()` for
 * runs that never reach the ledger (`running`/`cancelled`/a runner-level
 * `failed`, which has no verdict to fold so it's reported as `incomplete`
 * — the badge enum has no separate slot for it). A `done` run is read from
 * the ledger only (its attestation is authoritative and already covers a
 * cache hit's requester), so a runner-level `done` row is skipped here to
 * avoid a duplicate/stale badge for the same runId. */
async function resolveReviewBadges(
  runner: ReviewRunner,
  sessionIds: readonly string[],
): Promise<Map<string, ReviewBadge[]>> {
  const idSet = new Set(sessionIds)
  const byId = new Map<string, { badge: ReviewBadge; at: string }[]>()
  const push = (sessionId: string, badge: ReviewBadge, at: string): void => {
    const arr = byId.get(sessionId)
    if (arr) arr.push({ badge, at })
    else byId.set(sessionId, [{ badge, at }])
  }
  for (const run of runner.list()) {
    if (run.status === "done") continue // covered by the ledger entry below
    if (!run.requesterSessionId || !idSet.has(run.requesterSessionId)) continue
    const verdict = run.status === "running" ? "running" : run.status === "cancelled" ? "cancelled" : "incomplete"
    const range = run.baseSha && run.headSha ? `${run.baseSha.slice(0, 7)}..${run.headSha.slice(0, 7)}` : undefined
    push(
      run.requesterSessionId,
      { runId: run.runId, verdict, binding: run.binding ?? "", ...(range ? { range } : {}), at: run.startedAt },
      run.startedAt,
    )
  }
  const entries = await runner.ledger.list({ requesterSessionIds: sessionIds })
  for (const entry of entries) {
    const sessionId = entry.attestation.requester?.sessionId
    if (!sessionId) continue
    const a = entry.attestation
    push(
      sessionId,
      {
        runId: a.runId,
        verdict: a.verdict,
        binding: a.binding,
        range: `${a.target.baseSha.slice(0, 7)}..${a.target.headSha.slice(0, 7)}`,
        at: a.createdAt,
      },
      a.createdAt,
    )
  }
  const result = new Map<string, ReviewBadge[]>()
  for (const [sessionId, badges] of byId) {
    result.set(
      sessionId,
      badges
        .sort((x, y) => y.at.localeCompare(x.at))
        .slice(0, 3)
        .map(b => b.badge),
    )
  }
  return result
}

/** Attach `reviews` onto every node (recursively) that `badgesFor` returns a
 * non-empty array for — leaves every other node untouched. Works for the
 * full-dump `tree` (nested `children`) and every navigation slice (flat
 * `children: []` on `children`/`parent`/`siblings` nodes; nested on
 * `descendants`). */
function attachReviewBadges(
  nodes: readonly SessionTreeNode[],
  badgesFor: (id: string) => ReviewBadge[] | undefined,
): SessionTreeNode[] {
  return nodes.map(n => {
    const reviews = badgesFor(n.id)
    return {
      ...n,
      ...(reviews && reviews.length > 0 ? { reviews } : {}),
      children: attachReviewBadges(n.children, badgesFor),
    }
  })
}

/**
 * Build a nested session tree from a (scoped) flat list. Roots are
 * sessions whose `parentSessionId` is absent or points outside the
 * provided list (the list is already scoped when called from the
 * tool handler). Each root carries its descendants as nested
 * `children`, breadth-first insertion, depth-sorted within siblings.
 *
 * Exported for testing.
 */
export function buildSessionTree(
  sessions: readonly import("./sessions.js").SessionDescriptor[],
): SessionTreeNode[] {
  const idSet = new Set(sessions.map(s => s.id))
  // Build parent→children index.
  const childrenOf = new Map<string, import("./sessions.js").SessionDescriptor[]>()
  for (const s of sessions) {
    if (s.parentSessionId && idSet.has(s.parentSessionId)) {
      const arr = childrenOf.get(s.parentSessionId)
      if (arr) arr.push(s)
      else childrenOf.set(s.parentSessionId, [s])
    }
  }
  // Identify nodes that spawned at least one child (isOrchestrator).
  const orchestratorIds = new Set(childrenOf.keys())

  const toNode = (s: import("./sessions.js").SessionDescriptor): SessionTreeNode => ({
    id: s.id,
    ...(s.label ? { label: s.label } : {}),
    status: s.status,
    currentPhase: s.currentPhase,
    secondsSinceLastActivity: s.secondsSinceLastActivity,
    toolCallsThisTurn: s.toolCallsThisTurn,
    depth: s.depth ?? 0,
    ...(s.adapterSlug ? { adapterSlug: s.adapterSlug } : {}),
    ...((s.harness ?? s.adapterSlug) ? { harness: s.harness ?? s.adapterSlug } : {}),
    ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
    ...(s.origin ? { origin: s.origin } : {}),
    ...(s.continuedFrom ? { continuedFrom: s.continuedFrom } : {}),
    ...(s.continuationGeneration !== undefined
      ? { continuationGeneration: s.continuationGeneration }
      : {}),
    ...(s.workspaceSlug ? { workspaceSlug: s.workspaceSlug } : {}),
    ...(s.worktreePath ? { worktreePath: s.worktreePath } : {}),
    isOrchestrator: orchestratorIds.has(s.id),
    children: (childrenOf.get(s.id) ?? [])
      .sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0))
      .map(toNode),
  })

  // Roots: no parentSessionId, or parent is outside the scoped list.
  return sessions
    .filter(s => !s.parentSessionId || !idSet.has(s.parentSessionId))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .map(toNode)
}

export interface RegisterSessionToolsOptions {
  registry: SessionsRegistry
  /** Where `includeExternal` reads the Desktop conversation store (test seam). */
  desktopListOptions?: DesktopListOptions
  /** What each session's harness actually loaded from the daemon's `/mcp`
   *  mount; folded into `session_capabilities.mcpServers`. */
  mcpObservations?: McpObservationStore
  /** Absolute path to the workspace root the daemon is bound to — the
   *  SAME workspace `command_execute` gates against. Required (not
   *  optional) on purpose: `terminal_start` resolves its terminal-gate
   *  mode from this workspace's allowlist file, and an unconfigured
   *  host silently running ungated terminals is exactly the defect
   *  class the gate exists to close. */
  workspace: string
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
   *  MCP tool. Without it the tool returns a clear "not configured" error
   *  pointing at the host wiring. */
  installAgentAdapter?: AgentAdapterInstaller
  /** Optional catalog lister — when wired, exposes the read-only
   *  `catalog_models` MCP tool. Without it the tool returns a clear "not
   *  configured" error pointing at the host wiring. */
  listCatalogModels?: CatalogModelsLister
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.ensureLlmEndpointRunning`. */
  ensureLlmEndpointRunning?: SpawnAgentSessionDeps["ensureLlmEndpointRunning"]
  /** Forwarded to `registerAgentTools`, see
   *  `RegisterAgentToolsOptions.loadCommandAllowlist`. */
  loadCommandAllowlist?: RegisterAgentToolsOptions["loadCommandAllowlist"]
  /** config.json `defaults` loader — same seam as
   *  `RestartAgentSessionOptions.loadDefaultsConfig` in session-restart-core.ts.
   *  Threaded into `session_restart`'s pty-native billing-auth re-resolution
   *  (`resolveResumeAuth`) so tests can inject a stub instead of touching the
   *  real `~/.agentproto/config.json`. Defaults to reading the real file via
   *  `loadConfig` when omitted, same as every other restart call site. */
  loadDefaultsConfig?: () => Promise<SpawnDefaultsConfig | undefined>
  /** Forwarded to `registerAgentTools` — the daemon's own plain `/mcp`
   *  gateway URL, defaulted onto `hermes` `agent_start` spawns that
   *  pass no `mcpServers`. See `RegisterAgentToolsOptions.daemonMcpUrl`. */
  daemonMcpUrl?: string
  /** Optional MCP proxy registry — when wired, exposes 3 tools that
   *  let the operator drive imported MCPs (chrome-devtools, goose-bridge,
   *  …) through the daemon as a single MCP entry point. */
  mcpProxy?: McpProxyRegistry
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.deviceMirrorSync`. */
  deviceMirrorSync?: RegisterAgentToolsOptions["deviceMirrorSync"]
  /** Optional cron scheduler: used by `session_restart` to RE-ARM the
   *  cron jobs that targeted the restarted session: a restart continues the
   *  conversation under a NEW id, so a `prompt-session` job naming the old
   *  id would fail its next tick. Omitted → no re-arm (the restart still
   *  works; only the cron target goes stale). */
  cronScheduler?: CronScheduler
  /** Whether the registry was constructed with a PTY factory — when
   *  true, expose the four terminal session tools. When false, the
   *  tools return a clear "not configured" error. */
  ptyEnabled?: boolean
  /** Optional allowlist — when set, only tools whose name is in the
   *  set are registered (the scoped orchestrator sub-gateway, WP2).
   *  Omitted → register everything, today's behaviour. */
  toolSubset?: ReadonlySet<string>
  /** Optional orchestrator-injection builder (WP3). When wired, the
   *  `orchestrator` field on `agent_start` mints a scoped
   *  sub-gateway token, builds the `mcpServers` entry pointing the
   *  child at `/mcp/orchestrator?scope=<token>`, and returns a
   *  `bindLifecycle` hook the handler calls (with the spawned session
   *  id) so the token is revoked when that session exits. Closed over
   *  the gateway's scope-token registry + HTTP port + session-event
   *  bus in `createGateway`. Omitted → `orchestrator` is rejected with
   *  a clear "not enabled" error. */
  buildOrchestratorMcp?: RegisterAgentToolsOptions["buildOrchestratorMcp"]
  /** Calling orchestrator's scope (orchestrator WP4). Present ONLY on
   *  the scoped sub-gateway server (built per-request from a verified
   *  scope-token), absent on the root `/mcp` server. When present it is
   *  the identity of the orchestrator driving these tools, so:
   *    - spawns are attributed (`parentSessionId = ownerSessionId`,
   *      `depth = depth + 1`) and gated by the depth cap + child quota;
   *    - `session_list`/`agent_sessions_list`/`agent_kill` are
   *      restricted to the caller's subtree.
   *  Absent → full visibility, depth-0 spawns, no parent (today's root
   *  behaviour). */
  callerScope?: OrchestratorScope
  /** Forwarded to `registerAgentTools` — the trusted `?callerSessionId=` of
   *  this `/mcp` request, used as the implicit auto-parent for attach-by-
   *  default. See `RegisterAgentToolsOptions.callerSessionId`. */
  callerSessionId?: string
  /** The daemon's single screencast reader (the one behind `GET
   *  /sessions/:id/screencast.jpg`), backing `session_screencast_frame`.
   *  Omitted → the tool answers its normal miss message. */
  sessionScreencast?: SessionScreencastReader
  /** Forwarded to `registerAgentTools`: the session a valid session token on
   *  this `/mcp` request was minted for. See
   *  `RegisterAgentToolsOptions.credentialSessionId`. */
  credentialSessionId?: string
  /** Forwarded to `registerAgentTools` — the connecting client's source label
   *  from this `/mcp` request's `?origin=` query, used as the default origin
   *  for a spawn that doesn't set its own. See
   *  `RegisterAgentToolsOptions.mcpBridgeOrigin`. */
  mcpBridgeOrigin?: string
  /** Optional webhook notifier — when provided, per-session `notifyUrl`
   *  values from `agent_start` are registered on spawn and
   *  unregistered on exit via the session-event bus. */
  webhookNotifier?: WebhookNotifier
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.loadRoleRegistry`. */
  loadRoleRegistry?: RegisterAgentToolsOptions["loadRoleRegistry"]
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.resolveSandboxProvider`. */
  resolveSandboxProvider?: SandboxProviderResolver
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.provisionWorktree`. */
  provisionWorktree?: RegisterAgentToolsOptions["provisionWorktree"]
  /** Process-stats sampler behind `session_list({stats})` / `session_stats`.
   *  Defaults to the process-wide shared service; tests inject a fake table. */
  processStats?: ProcessStatsService
  /** Host-load collector behind `host_load`. Defaults to the process-wide
   *  shared service; tests inject fake probes. */
  hostLoad?: HostLoadService
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.resolveWorktreeIsolation`. */
  resolveWorktreeIsolation?: RegisterAgentToolsOptions["resolveWorktreeIsolation"]
  /** Forwarded to `registerAgentTools` — the completion-policy supervisor used
   *  to auto-attach a windowed cost-budget policy for an `agent_start` carrying
   *  `costBudget` (phase 4). See `RegisterAgentToolsOptions.supervisor`. */
  supervisor?: RegisterAgentToolsOptions["supervisor"]
  /** Task ledger — lets `session_checkpoint` / `session_continue_fresh` fill
   *  the checkpoint's `nextStep` from the session's open tasks. Optional:
   *  without it (and without `supervisor` for the last gate result) the
   *  checkpoint falls back to the transcript alone. */
  taskLedger?: TaskLedger
  /** Forwarded to `registerAgentTools` — config.json
   *  `defaults.agentPromptInterrupt`, the unset-default for `interrupt` on
   *  `agent_prompt` / `message_parent`. See
   *  `RegisterAgentToolsOptions.defaultAgentPromptInterrupt`. */
  defaultAgentPromptInterrupt?: RegisterAgentToolsOptions["defaultAgentPromptInterrupt"]
  /** Forwarded to `registerAgentTools` — config.json
   *  `defaults.messaging.allowSiblings`. */
  messagingAllowSiblings?: RegisterAgentToolsOptions["messagingAllowSiblings"]
  /** `defaults.messaging.allowSameWorkspace` - forwarded to
   *  `registerAgentTools`. */
  messagingAllowSameWorkspace?: RegisterAgentToolsOptions["messagingAllowSameWorkspace"]
  /** `defaults.messaging.peerGroups` - forwarded to
   *  `registerAgentTools`. */
  messagingPeerGroups?: RegisterAgentToolsOptions["messagingPeerGroups"]
  /** `defaults.messaging.grants` - forwarded to `registerAgentTools`. */
  messagingGrants?: RegisterAgentToolsOptions["messagingGrants"]
  /** `defaults.messaging.peerBinding` - forwarded to
   *  `registerAgentTools`. */
  messagingPeerBinding?: RegisterAgentToolsOptions["messagingPeerBinding"]
  /** Forwarded to `registerAgentTools` — config.json
   *  `defaults.messaging.agentInterrupt`. */
  messagingAgentInterrupt?: RegisterAgentToolsOptions["messagingAgentInterrupt"]
  /** `delivery.apply` - forwarded to `registerAgentTools`. */
  deliveryApply?: RegisterAgentToolsOptions["deliveryApply"]
  /** `defaults.messaging.anonymousSend` - forwarded to `registerAgentTools`. */
  messagingAnonymousSend?: RegisterAgentToolsOptions["messagingAnonymousSend"]
  messagingLabelAddressing?: RegisterAgentToolsOptions["messagingLabelAddressing"]
  /** `mcp.noCallerIdentity` - forwarded to `registerAgentTools`. */
  noCallerIdentity?: RegisterAgentToolsOptions["noCallerIdentity"]
  /** `mcp.noCallerIdentity: "ask"` - forwarded to `registerAgentTools`. */
  requestAnonymousMessageApproval?: RegisterAgentToolsOptions["requestAnonymousMessageApproval"]
  /**
   * Optional git-worktree status lister powering `worktree_status`.
   * Injected here (rather than defaulted inside the runtime) because the join
   * runs over `@agentproto/worktree`, a dependency the runtime deliberately
   * does NOT take. The CLI wires it. Omitted → `worktree_status` returns a
   * clear "not enabled" error.
   */
  listWorktreeStatuses?: WorktreeStatusLister
  /**
   * Optional git-worktree `gc` runner powering `worktree_gc`. Injected here
   * (rather than defaulted inside the runtime) for the same reason as
   * `listWorktreeStatuses`: the plan/apply engine runs over
   * `@agentproto/worktree`, a dependency the runtime deliberately does NOT
   * take. The CLI wires it. Omitted → `worktree_gc` returns a clear "not
   * enabled" error.
   */
  runWorktreeGc?: WorktreeGcRunner
  /**
   * Optional branch-`gc` runner powering `branch_gc` — same injection reason
   * as `runWorktreeGc` (the engine lives in `@agentproto/worktree`). Omitted
   * → `branch_gc` returns a clear "not enabled" error.
   */
  runBranchGc?: BranchGcRunner
  /**
   * Optional sandbox-checkpoint-`gc` runner powering
   * `sandbox_checkpoint_gc` — same injection reason as `runBranchGc` (the
   * engine lives in `@agentproto/worktree`). Omitted → the tool returns a
   * clear "not enabled" error.
   */
  runSandboxCheckpointGcSweep?: SandboxCheckpointGcRunner
  /** Optional verdict recorder powering `branch_gc_verdict`. Same injection reason. */
  recordBranchGcVerdict?: BranchGcVerdictRecorder
  /** Optional verdict reader powering `branch_gc_verdict_get`. Same injection reason. */
  readBranchGcVerdict?: BranchGcVerdictReader
  /** Optional restorer powering `branch_gc_restore`. Same injection reason. */
  restoreBranchGc?: BranchGcRestorer
  /** Directory `branch_gc`'s background jobs write their finished result to
   *  (the file `branch_gc_status`'s `resultPath` points at). Defaults to
   *  `~/.agentproto/branch-gc/jobs`. Injectable so tests can point it at a
   *  temp dir instead of the real home directory. */
  branchGcJobsDir?: string
  /** Same, for `sandbox_checkpoint_gc`'s background jobs
   *  (`sandbox_checkpoint_gc_status`). Defaults to
   *  `~/.agentproto/sandbox-checkpoint-gc/jobs`. */
  sandboxCheckpointGcJobsDir?: string
  /** Same, for `worktree_gc`'s background jobs (`worktree_gc_status`).
   *  Defaults to `~/.agentproto/worktree-gc/jobs`. */
  worktreeGcJobsDir?: string
  /** Same, for `session_wrapup_plan`'s background jobs
   *  (`session_wrapup_status`). Defaults to `~/.agentproto/session-wrapup/jobs`. */
  sessionWrapupJobsDir?: string
  /** Same, for `session_gc`'s background jobs (`session_gc_status`).
   *  Defaults to `~/.agentproto/session-gc/jobs`. */
  sessionGcJobsDir?: string
  /** Same, for `session_wrapup_apply`'s background jobs (polled through
   *  `session_wrapup_status`, ids `swa_…`). Defaults to
   *  `~/.agentproto/session-wrapup/apply-jobs`. */
  sessionWrapupApplyJobsDir?: string
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.isSessionChatInstalled`. */
  isSessionChatInstalled?: RegisterAgentToolsOptions["isSessionChatInstalled"]
  /** The gateway-singleton review runner (review-runner.ts) — when wired,
   *  `session_tree` attaches a `reviews` badge (latest 3) to every node that
   *  has requested a review. Omitted ⇒ `session_tree` never carries
   *  `reviews`, same output as before this field existed. */
  reviewRunner?: ReviewRunner
}

/** MCP clients commonly stringify scalar arguments ("true"/"false"/"42").
 *  These coercers let a flag work whether the client sends a real JSON
 *  boolean/number or its string form — avoids opaque "expected boolean,
 *  received string" validation errors over the wire. */
const mcpBool = z.preprocess(
  v => (v === "true" ? true : v === "false" ? false : v),
  z.boolean(),
)
const mcpNumber = z.preprocess(
  v => (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : v),
  z.number(),
)

// ── session_list COMPACT projection (PR-10) ──────────────────────────────
// The default per-item shape for `session_list`: the identity fields a
// caller needs to list, filter, and route follow-ups to the right session —
// nothing else. The bulky/rarely-needed descriptor echo (context-continuity
// policy detail, available commands, watcher rosters, AGENTS.md/RULES.md
// content, auth + access-profile echoes, adapter config paths, restart
// bookkeeping, …) stays behind `full: true` / `compact: false`, which
// return the unmodified SessionDescriptor exactly as before.
export interface SessionListCompactItem {
  id: string
  kind: SessionDescriptor["kind"]
  origin?: string
  name?: string
  label?: string
  /** AIP-46 operator ref this session is bound to (compact form). */
  operator?: string
  /** Present only when the caller passed `operatorDigests` and the session
   *  records an operator digest: true when they differ. */
  operatorStale?: boolean
  status: SessionDescriptor["status"]
  /** Worktree-provisioning progress of a `starting` row (`queued` with a
   *  1-based `position`, or `running`, plus the `phase`) — see
   *  `SessionDescriptor.provisioning`. Absent once provisioning is over. */
  provisioning?: SessionDescriptor["provisioning"]
  /** Liveness (stamped at read time by the registry) — the unambiguous
   *  signal; `status` alone is a lifecycle classification, not liveness. */
  alive?: boolean
  /** True only on a COLD row — history the registry dropped at boot but
   *  whose transcript is still on disk (`session-cold-list.ts`). Such a row
   *  is a terminal record: no pid, not promptable. */
  cold?: boolean
  pty?: boolean
  /** Who launched this session, as derived text (`launchedByText`): a parent
   *  or caller session, the operator, or only the origin channel. No label
   *  lookup is done here, so a parent is shown by id only. Absent when no
   *  provenance field is set. Not persisted; the full descriptor is untouched. */
  launchedBy?: string
  /** What was actually run — quoted joined, same string the full record carries. */
  command: string
  cwd?: string
  /** @deprecated Read `harness`; removed in the next major of @agentproto/runtime. */
  adapterSlug?: string
  /** Canonical harness slug (always set when `adapterSlug` is). */
  harness?: string
  model?: string
  busy?: boolean
  awaitingInput?: boolean
  blockedOn?: SessionDescriptor["blockedOn"]
  /** True when the agent accepts steering (`SessionDescriptor.capabilities`)
   *  — a `steer` message can reach its running turn. Absent when not. */
  steering?: boolean
  /** Prompts still waiting to reach this session (queued behind a running
   *  turn), each with its age — `stale` once past the staleness threshold.
   *  Absent when nothing is pending. */
  pendingPrompts?: SessionDescriptor["pendingPrompts"]
  /** How many background tasks the agent still has running — the
   *  "idle, but waiting on N background tasks" signal. Absent when none;
   *  the task list itself is on the full record (`backgroundTasks`). */
  backgroundTaskCount?: number
  lastActivityAt?: string
  startedAt: string
  exitCode?: number
  depth?: number
  parentSessionId?: string
  /** Set when this session was spawned by `session_continue_fresh` — the
   *  source session's id. A DIFFERENT lineage edge than `parentSessionId`
   *  (a continue-fresh spawn nests under the source's own parent, as a
   *  sibling, not a child of the source) — see `SessionDescriptor.continuedFrom`
   *  and its `handoff` field (full record only) for the harness the
   *  checkpoint moved from/to. */
  continuedFrom?: string
  /** Separate continue-fresh / revival lineage generation — see
   *  `SessionDescriptor.continuationGeneration` (absent on a base row). */
  continuationGeneration?: number
  // Usage scalars (small, and codified as session_list output by
  // session-usage-mcp.test.ts): cheap badge signals for list views.
  usageSource?: SessionDescriptor["usageSource"]
  billing?: SessionDescriptor["billing"]
  paidCostUsd?: number
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  contextSize?: number
  contextSizeSource?: SessionDescriptor["contextSizeSource"]
  contextUsed?: number
  /** What an ENDED agent-cli session produced — the derived outcome's status
   *  plus the first 120 chars of its summary (`compactOutcome`). The full
   *  record (`full: true`) carries the whole `outcome`. */
  outcome?: SessionOutcomeCompact
  /** Mirrors `SessionDescriptor.lastTurnErroredAt` — the last turn that
   *  failed IN-BAND while the adapter process stayed alive (`status` stays
   *  `"running"`). Absent otherwise. Surfaced in the compact projection so
   *  a poller sees an errored turn without reading `full: true` or the raw
   *  transcript — the exact gap that made a session whose turn died on an
   *  upstream API error look identical to a healthy idle one. */
  lastTurnErroredAt?: SessionDescriptor["lastTurnErroredAt"]
  /** Mirrors `SessionDescriptor.lastError` (capped at 2000 chars) — why an
   *  errored session died (spawn failure, crash). Absent otherwise. */
  lastError?: string
  /** Mirrors `SessionDescriptor.lastTurnErrorMessage` — the captured error
   *  text for `lastTurnErroredAt`. Absent when that timestamp is absent, or
   *  when the adapter reported `reason:"error"` with no in-band `error`
   *  event to capture a message from. */
  lastTurnErrorMessage?: SessionDescriptor["lastTurnErrorMessage"]
  /** Mirrors `SessionDescriptor.lastTurnReason` — the last completed turn's
   *  reported reason (e.g. `"completed"`, `"error"`, `"aborted"`). Absent
   *  when no reason was reported. */
  lastTurnReason?: SessionDescriptor["lastTurnReason"]
  /** Mirrors `SessionDescriptor.lastTurnEmpty` — true when the last
   *  completed turn produced zero assistant output and zero tool calls.
   *  Absent (not `false`) on a productive turn. */
  lastTurnEmpty?: SessionDescriptor["lastTurnEmpty"]
  /** Mirrors `SessionDescriptor.firstTurnFailed` — device-spawn only: the
   *  first turn ended errored or empty (bad model id / host-side adapter
   *  error). Absent otherwise. */
  firstTurnFailed?: SessionDescriptor["firstTurnFailed"]
  /** Mirrors the derived `SessionDescriptor.interrupted` — true when a daemon
   *  restart killed this session mid-turn and that turn was NOT re-run
   *  (`session_continue_interrupted` sends it a continue prompt). Absent
   *  otherwise. */
  interrupted?: true
  /** Mirrors `SessionDescriptor.rssBytes` — only present when the request
   *  opted in with `withMemory: true` (it costs a `ps` spawn). */
  rssBytes?: number
  /** Mirrors `SessionDescriptor.stats` - only present when the request opted
   *  in with `stats: true | "full"`. */
  stats?: SessionDescriptor["stats"]
  // Device-sandbox identity mapping (BOOTSTRAP P7a) — see the descriptor
  // fields' docs. A device-mirrored row carries them even in the compact
  // projection so "host: <id>" is list-visible.
  hostSessionId?: SessionDescriptor["hostSessionId"]
  hostFingerprint?: SessionDescriptor["hostFingerprint"]
  /** `kind: "external"` rows only (`includeExternal`): the claimed host
   *  (e.g. `claude-desktop`) and the last MCP request / inbox poll instant. */
  externalHost?: SessionDescriptor["externalHost"]
  lastSeenAt?: SessionDescriptor["lastSeenAt"]
  /** `cc:<id>` rows only (`includeExternal`): the conversation as Claude
   *  Desktop shows it (title, cwd, repo, last activity, last message). */
  desktop?: DesktopRowInfo
}

/** The `launchedBy` key of a compact row: present only when some provenance
 *  field is set, so a plain root row keeps exactly its old shape. */
const launchedByField = (s: SessionDescriptor): { launchedBy?: string } => {
  const launchedBy = launchedByText(launchedByOf(s))
  return launchedBy ? { launchedBy } : {}
}

export const compactSessionItem = (s: SessionDescriptor): SessionListCompactItem => ({
  id: s.id,
  kind: s.kind,
  ...(s.origin ? { origin: s.origin } : {}),
  name: s.name,
  label: s.label,
  ...(s.operator ? { operator: s.operator } : {}),
  ...(s.operatorStale !== undefined ? { operatorStale: s.operatorStale } : {}),
  status: s.status,
  ...(s.provisioning ? { provisioning: { ...s.provisioning } } : {}),
  alive: s.alive,
  ...(s.cold ? { cold: true } : {}),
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
  ...(s.pendingPrompts?.length ? { pendingPrompts: s.pendingPrompts } : {}),
  ...(s.backgroundTasks?.length ? { backgroundTaskCount: s.backgroundTasks.length } : {}),
  ...((s as { desktop?: DesktopRowInfo }).desktop ? { desktop: (s as { desktop?: DesktopRowInfo }).desktop! } : {}),
  ...(s.kind === "external"
    ? {
        ...(s.externalHost ? { externalHost: s.externalHost } : {}),
        ...(s.lastSeenAt ? { lastSeenAt: s.lastSeenAt } : {}),
      }
    : {}),
  lastActivityAt: s.lastActivityAt,
  startedAt: s.startedAt,
  exitCode: s.exitCode,
  depth: s.depth,
  parentSessionId: s.parentSessionId,
  continuedFrom: s.continuedFrom,
  ...(s.continuationGeneration !== undefined
    ? { continuationGeneration: s.continuationGeneration }
    : {}),
  usageSource: s.usageSource,
  billing: s.billing,
  paidCostUsd: s.paidCostUsd,
  costUsd: s.costUsd,
  tokensIn: s.tokensIn,
  tokensOut: s.tokensOut,
  contextSize: s.contextSize,
  contextSizeSource: s.contextSizeSource,
  contextUsed: s.contextUsed,
  ...(s.outcome ? { outcome: compactOutcome(s.outcome) } : {}),
  ...(s.lastError ? { lastError: s.lastError.slice(0, 2000) } : {}),
  ...(s.lastTurnErroredAt !== undefined ? { lastTurnErroredAt: s.lastTurnErroredAt } : {}),
  ...(s.lastTurnErrorMessage !== undefined ? { lastTurnErrorMessage: s.lastTurnErrorMessage } : {}),
  ...(s.lastTurnReason !== undefined ? { lastTurnReason: s.lastTurnReason } : {}),
  ...(s.lastTurnEmpty !== undefined ? { lastTurnEmpty: s.lastTurnEmpty } : {}),
  ...(s.firstTurnFailed ? { firstTurnFailed: true as const } : {}),
  ...(s.interrupted ? { interrupted: true as const } : {}),
  ...(s.rssBytes !== undefined ? { rssBytes: s.rssBytes } : {}),
  ...(s.stats !== undefined ? { stats: s.stats } : {}),
  // Device-sandbox identity mapping (BOOTSTRAP P7a) — a device-mirrored row
  // surfaces which HOST session id the real conversation lives under, so a
  // UI can show "host: <id>" straight off the list.
  ...(s.hostSessionId ? { hostSessionId: s.hostSessionId } : {}),
  ...(s.hostFingerprint ? { hostFingerprint: s.hostFingerprint } : {}),
  ...launchedByField(s),
})

// ── session_commands rows ────────────────────────────────────────────────
// One slash-command entry, served page by page by the `session_commands`
// tool. The COMPACT row (name/description/hint/scope) is exactly what the
// VS Code transcript panel reads; the harness' own `input` / `_meta` blobs
// stay behind `full: true`.

/** The raw command entry, as mirrored from the harness' ACP
 *  `available-commands` event onto the session descriptor. */
type RawSessionCommand = NonNullable<SessionDescriptor["availableCommands"]>[number]

/** One `session_commands` row, the FLATTENED command entry: the harness'
 *  nested `input.hint` / `_meta.scope` become top-level `hint` / `scope`, and
 *  the original blobs are kept alongside for `full: true`. */
export interface SessionCommandItem {
  name: string
  description?: string
  hint?: string
  scope?: string
  input?: { hint?: string } | null
  _meta?: { scope?: string; path?: string; bareName?: string; qualifiedName?: string }
}

/** Flatten one raw command entry into a `session_commands` row. */
export const sessionCommandItem = (c: RawSessionCommand): SessionCommandItem => ({
  name: c.name,
  ...(c.description ? { description: c.description } : {}),
  ...(c.input?.hint ? { hint: c.input.hint } : {}),
  ...(c._meta?.scope ? { scope: c._meta.scope } : {}),
  ...(c.input !== undefined ? { input: c.input } : {}),
  ...(c._meta !== undefined ? { _meta: c._meta } : {}),
})

/** The default (`compact`) row: identity + human-readable text only. */
export const compactSessionCommandItem = (c: SessionCommandItem): SessionCommandItem => ({
  name: c.name,
  ...(c.description ? { description: c.description } : {}),
  ...(c.hint ? { hint: c.hint } : {}),
  ...(c.scope ? { scope: c.scope } : {}),
})

// ── batch compact projections (tool-transformer migration) ───────────────
// One compact projection per migrated list tool, same shape philosophy as
// `compactSessionItem`: identity/routing fields + small usage scalars by
// default; bulky, sensitive, or rarely-needed fields stay behind `full: true`.

/** Default per-item shape for `mcp_discovered_list`: enough to identify,
 *  attribute, and route `mcp_import` — never the spawn details. */
export interface DiscoveredMcpCompactItem {
  id: string
  source: DiscoveredMcp["source"]
  scope: string
  name: string
  type: DiscoveredMcp["type"]
}

export const compactDiscoveredMcp = (m: DiscoveredMcp): DiscoveredMcpCompactItem => ({
  id: m.id,
  source: m.source,
  scope: m.scope,
  name: m.name,
  type: m.type,
})

/** Default per-item shape for `mcp_imported_list`: the curated-set bookkeeping
 *  (id/alias/addedAt) plus the snapshot's identity trio. The full snapshot —
 *  command/args/env/headers, some of it secret-bearing — stays behind
 *  `full: true`. */
export interface ImportedMcpCompactEntry {
  id: string
  alias: string
  addedAt: string
  source: DiscoveredMcp["source"]
  name: string
  type: DiscoveredMcp["type"]
}

export const compactImportedMcpEntry = (
  e: ImportedMcpEntry,
): ImportedMcpCompactEntry => ({
  id: e.id,
  alias: e.alias,
  addedAt: e.addedAt,
  source: e.snapshot.source,
  name: e.snapshot.name,
  type: e.snapshot.type,
})

/** Default per-item shape for `skill_imported_list`: the curated-set
 *  bookkeeping (id/alias/addedAt) plus the content hash used to detect
 *  drift. The `sourcePath` (the folder the user pointed at) stays behind
 *  `full: true`. */
export interface ImportedSkillCompactEntry {
  id: string
  alias: string
  addedAt: string
  sha: string
}

export const compactImportedSkillEntry = (
  e: ImportedSkillEntry,
): ImportedSkillCompactEntry => ({
  id: e.id,
  alias: e.alias,
  addedAt: e.addedAt,
  sha: e.sha,
})

/** Default per-item shape for `mcp_imported_tool_list`: name + description.
 *  The upstream `inputSchema` (the bulky part) and `_meta` stay behind
 *  `full: true` / a `fields` allowlist naming them. */
export interface ProxyToolCompactItem {
  name: string
  description?: string
}

export const compactProxyTool = (t: ProxyToolDescriptor): ProxyToolCompactItem => ({
  name: t.name,
  ...(t.description !== undefined ? { description: t.description } : {}),
})

/** Default per-item shape for `session_queue_list`: position/origin/preview
 *  + the stable id needed to route `session_queue_promote`/`deliver`/`drop`.
 *  `queuedAt` stays behind `full: true`. */
export interface QueuedPromptCompactItem {
  id: string
  origin: string
  preview: string
  position: number
}

export const compactQueuedPromptView = (
  q: QueuedPromptView,
): QueuedPromptCompactItem => ({
  id: q.id,
  origin: q.origin,
  preview: q.preview,
  position: q.position,
})

/** Default per-item shape for `worktree_status`: the worktree identity +
 *  PR/class scalars. The per-session roster (`sessions[]`) stays behind
 *  `full: true`. */
export interface WorktreeStatusCompactItem {
  path: string
  branch: string | null
  class: WorktreeStatusView["class"]
  reclaimable: boolean
  dirty: WorktreeStatusView["dirty"]
  changes?: WorktreeStatusView["changes"]
  base: WorktreeStatusView["base"]
  pr: WorktreeStatusView["pr"]
  liveness: WorktreeStatusView["liveness"]
}

export const compactWorktreeStatus = (
  w: WorktreeStatusView,
): WorktreeStatusCompactItem => ({
  path: w.path,
  branch: w.branch,
  class: w.class,
  reclaimable: w.reclaimable,
  dirty: w.dirty,
  ...(w.changes ? { changes: w.changes } : {}),
  base: w.base,
  pr: w.pr,
  liveness: w.liveness,
})

/** Projection for `terminal_sessions_list` / `command_list`: session_list's
 *  compact shape plus the provenance scalars (`origin`, `callerSessionId`)
 *  those tools' callers route on. */
export interface SessionListCompactItemWithProvenance
  extends SessionListCompactItem {
  origin?: string
  callerSessionId?: string
}

export const compactSessionItemWithProvenance = (
  s: SessionDescriptor,
): SessionListCompactItemWithProvenance => ({
  ...compactSessionItem(s),
  ...(s.origin !== undefined ? { origin: s.origin } : {}),
  ...(s.callerSessionId !== undefined ? { callerSessionId: s.callerSessionId } : {}),
})

// ── background jobs (module scope) ───────────────────────────────────
// `branch_gc`, `worktree_gc` and `session_wrapup_plan` can each run for
// minutes — past the ~49 s an MCP caller should expect per call — so they
// support `wait: false` / `waitMs` and a `*_status` poll tool. The registries
// live at MODULE scope (one per daemon process, shared across the per-
// connection McpServers); the machinery is in `./background-jobs.ts`.
const branchGcJobs = createBackgroundJobRegistry<BranchGcResult>({
  idPrefix: "bgc_",
  defaultDir: join(agentprotoHome(), "branch-gc", "jobs"),
})
const sandboxCheckpointGcJobs = createBackgroundJobRegistry<SandboxCheckpointGcResult>({
  idPrefix: "scg_",
  defaultDir: join(agentprotoHome(), "sandbox-checkpoint-gc", "jobs"),
})
interface SessionWrapupPlanResult {
  entries: SessionWrapupEntry[]
  totals: Partial<Record<SessionWrapupClass, number>>
}
const sessionWrapupJobs = createBackgroundJobRegistry<SessionWrapupPlanResult>({
  idPrefix: "swp_",
  defaultDir: join(agentprotoHome(), "session-wrapup", "jobs"),
})

/** A `session_gc` run's result, whichever mode ran (archive/forget,
 *  `retention`, `adapterCaches`): the registry method's own reply. */
type SessionGcResult = unknown
const sessionGcJobs = createBackgroundJobRegistry<SessionGcResult>({
  idPrefix: "sgc_",
  defaultDir: join(agentprotoHome(), "session-gc", "jobs"),
})
const sessionGcBackgroundView = (job: BackgroundJob<SessionGcResult>): object =>
  sessionGcJobs.backgroundView(job, {
    tool: "session_gc_status",
    hint:
      "Running in the background (it keeps going even if you never poll). " +
      "Call session_gc_status with this jobId about every 30 s; when done it " +
      "returns the same result session_gc returns inline.",
  })

interface SessionWrapupApplyResult {
  results: Array<{ sessionId: string; ok: boolean; class?: SessionWrapupClass; action?: "closed" | "flagged"; error?: string }>
}
const sessionWrapupApplyJobs = createBackgroundJobRegistry<SessionWrapupApplyResult>({
  idPrefix: "swa_",
  defaultDir: join(agentprotoHome(), "session-wrapup", "apply-jobs"),
})

/** Default window `worktree_gc` / `session_wrapup_plan` block for before
 *  falling back to the background view (under a ~60 s MCP client timeout). */
const BACKGROUND_DEFAULT_WAIT_MS = 25_000
/** `session_wrapup_apply` `judgedBy` sentinel: the steward workflow's own rule verdict. */
const STEWARD_RULES_JUDGE = "steward-rules"

/** The structured outcome fields of a tool call, with `by` defaulted from who
 *  judged it: the rules sentinel / nobody ⇒ `fallbackBy`, a `jev…` judge ⇒
 *  jev, any other judge id ⇒ agent. */
function pickOutcomeDetail(
  input: { reason?: string; question?: string; errorKind?: string; nextStep?: string; by?: string; judgedBy?: string },
  fallbackBy: OutcomeBy = "steward-rules",
): OutcomeDetail {
  const derived: OutcomeBy = !input.judgedBy
    ? fallbackBy
    : input.judgedBy === STEWARD_RULES_JUDGE
      ? "steward-rules"
      : input.judgedBy.startsWith("jev")
        ? "jev"
        : "agent"
  return sanitizeOutcomeDetail({ ...input, by: input.by ?? derived })
}

const branchGcBackgroundView = (job: BackgroundJob<BranchGcResult>): object =>
  branchGcJobs.backgroundView(job, {
    tool: "branch_gc_status",
    hint:
      "Running in the background; a plan on a large repo takes a few minutes. " +
      "Call branch_gc_status with this jobId about every 30 s. When done it " +
      "returns the summary and, once the file exists, a resultPath holding " +
      "the full result (pass full: true to get a filtered/paged slice inline).",
  })

/** The `done` view `branch_gc_status` returns — identical for an in-memory
 *  job and one rebuilt from its on-disk result file (Part of the
 *  disk-fallback contract: callers see the same shape either way). */
const branchGcDoneView = (
  jobId: string,
  resultPath: string | undefined,
  result: BranchGcResult,
  slice: BranchGcResultSliceInput | undefined,
  endedAt?: string,
): object => ({
  jobId,
  status: "done",
  ...(endedAt !== undefined ? { endedAt } : {}),
  ...(resultPath !== undefined ? { resultPath } : {}),
  summary: result.summary,
  // Apply results carry the restore log path, a per-outcome tally and the
  // per-scope deleted/skipped/failed summary — exactly what a caller needs
  // to decide "safe?" without fetching the full ~MB result with `full: true`.
  // Result files written before `applySummary` existed are summarised here.
  ...(result.mode === "apply"
    ? {
        restoreLog: result.restoreLog ?? null,
        bundle: result.bundle ?? null,
        outcomeCounts: result.outcomes.reduce<Record<string, number>>((acc, o) => {
          acc[o.result] = (acc[o.result] ?? 0) + 1
          return acc
        }, {}),
        applySummary: result.applySummary ?? summarizeBranchGcApply(result),
      }
    : {}),
  ...(slice ? sliceBranchGcResult(result, slice) : {}),
})

const sandboxCheckpointGcBackgroundView = (job: BackgroundJob<SandboxCheckpointGcResult>): object =>
  sandboxCheckpointGcJobs.backgroundView(job, {
    tool: "sandbox_checkpoint_gc_status",
    hint:
      "Running in the background; a first plan fetch on a big repo can take a " +
      "minute. Call sandbox_checkpoint_gc_status with this jobId about every " +
      "30 s. When done it returns the safe/keep/unknown summary (plus " +
      "deleted/skipped/failed on an apply) and a resultPath holding the full result.",
  })

/** The `done` view `sandbox_checkpoint_gc_status` returns — identical for an
 *  in-memory job and one rebuilt from its on-disk result file. */
const sandboxCheckpointGcDoneView = (
  jobId: string,
  resultPath: string | undefined,
  result: SandboxCheckpointGcResult,
  endedAt?: string,
): object => ({
  jobId,
  status: "done",
  ...(endedAt !== undefined ? { endedAt } : {}),
  ...(resultPath !== undefined ? { resultPath } : {}),
  summary: result.summary,
  ...(result.mode === "apply"
    ? { applySummary: result.applySummary ?? summarizeSandboxCheckpointGcApply(result) }
    : {}),
})

const sessionWrapupApplyBackgroundView = (job: BackgroundJob<SessionWrapupApplyResult>): object =>
  sessionWrapupApplyJobs.backgroundView(job, {
    tool: "session_wrapup_status",
    hint:
      "Running in the background (it keeps going even if you never poll). " +
      "Call session_wrapup_status with this jobId about every 30 s; when " +
      "done, `result` is the same `{ results }` session_wrapup_apply returns inline.",
  })

const sessionWrapupBackgroundView = (job: BackgroundJob<SessionWrapupPlanResult>): object =>
  sessionWrapupJobs.backgroundView(job, {
    tool: "session_wrapup_status",
    hint:
      "Running in the background. Call session_wrapup_status with this " +
      "jobId about every 30 s; when done it returns the same `{ entries, " +
      "totals }` session_wrapup_plan returns inline.",
  })

/** Shared `*_status` handler for jobs whose done view is just the result
 *  itself: memory first, then the on-disk result file, then not-found. */
const backgroundStatusResult = async <T>(
  toolName: string,
  jobs: ReturnType<typeof createBackgroundJobRegistry<T>>,
  jobId: string,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> => {
  const job = jobs.get(jobId)
  if (!job) {
    const parsed = await jobs.readResultFile(jobId)
    if (parsed === undefined) {
      return {
        content: [
          {
            type: "text",
            text: `${toolName} job '${jobId}' not found (no running job and no result file at ${jobs.resultPathFor(jobId)})`,
          },
        ],
        isError: true,
      }
    }
    return { content: [{ type: "text", text: JSON.stringify({ jobId, status: "done", resultPath: jobs.resultPathFor(jobId), result: parsed }) }] }
  }
  if (job.status !== "done") return { content: [{ type: "text", text: JSON.stringify(jobs.progressView(job)) }] }
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          jobId: job.id,
          status: "done",
          endedAt: job.endedAt,
          ...(job.resultPath !== undefined ? { resultPath: job.resultPath } : {}),
          result: job.result,
        }),
      },
    ],
  }
}

export function registerSessionTools(
  rawServer: McpServer,
  opts: RegisterSessionToolsOptions
): void {
  // When a subset is requested, every `server.tool(...)` below is
  // filtered through this one guard (ADR §4.2). No subset → raw server.
  const server = opts.toolSubset
    ? withToolSubset(rawServer, opts.toolSubset)
    : rawServer
  const {
    registry,
    workspace,
    mcpProxy,
    callerScope,
    callerSessionId,
    resolveAgentAdapter,
    listWorktreeStatuses,
    runWorktreeGc,
    runBranchGc,
    runSandboxCheckpointGcSweep,
    recordBranchGcVerdict,
    readBranchGcVerdict,
    restoreBranchGc,
    listCatalogModels,
    loadDefaultsConfig,
    reviewRunner,
    listAgentAdapters,
  } = opts
  /** The spawn dependencies shared by the continuation-style tools
   *  (`session_continue_fresh`, `session_handoff`, `session_migrate`). */
  const buildSpawnDeps = (
    resolve: NonNullable<typeof resolveAgentAdapter>,
  ): SpawnAgentSessionDeps => ({
    registry,
    resolveAgentAdapter: resolve,
    ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
    ...(opts.buildOrchestratorMcp ? { buildOrchestratorMcp: opts.buildOrchestratorMcp } : {}),
    ...(opts.webhookNotifier ? { webhookNotifier: opts.webhookNotifier } : {}),
    ...(opts.resolveSandboxProvider ? { resolveSandboxProvider: opts.resolveSandboxProvider } : {}),
    ...(opts.provisionWorktree ? { provisionWorktree: opts.provisionWorktree } : {}),
    ...(opts.resolveWorktreeIsolation ? { resolveWorktreeIsolation: opts.resolveWorktreeIsolation } : {}),
    ...(opts.loadRoleRegistry ? { loadRoleRegistry: opts.loadRoleRegistry } : {}),
    ...(listCatalogModels ? { listCatalogModels } : {}),
    ...(opts.ensureLlmEndpointRunning ? { ensureLlmEndpointRunning: opts.ensureLlmEndpointRunning } : {}),
  })

  const checkpointSources = createCheckpointSources({
    ...(opts.supervisor ? { supervisor: opts.supervisor } : {}),
    ...(opts.taskLedger ? { taskLedger: opts.taskLedger } : {}),
  })
  const ptyEnabled = opts.ptyEnabled === true
  // Point the module-level branch_gc job registry at the injected dir (tests
  // use this to avoid writing into the real home directory). Last write wins.
  if (opts.branchGcJobsDir) branchGcJobs.setDir(opts.branchGcJobsDir)
  if (opts.sandboxCheckpointGcJobsDir) sandboxCheckpointGcJobs.setDir(opts.sandboxCheckpointGcJobsDir)
  if (opts.worktreeGcJobsDir) worktreeGcJobs.setDir(opts.worktreeGcJobsDir)
  if (opts.sessionWrapupJobsDir) sessionWrapupJobs.setDir(opts.sessionWrapupJobsDir)
  if (opts.sessionGcJobsDir) sessionGcJobs.setDir(opts.sessionGcJobsDir)
  if (opts.sessionWrapupApplyJobsDir) sessionWrapupApplyJobs.setDir(opts.sessionWrapupApplyJobsDir)

  // Shared registration helper for the list tools migrated onto the AIP
  // contract layer (session_list's pattern): defineTool + implementTool +
  // a single-candidate builtin driver + toMcpTool with catchErrors() and
  // paginated() transformers. `body` returns the FULL, unprojected rows —
  // the compact projection is `project`'s job; errors thrown anywhere in
  // the body surface as the canonical MCP error result.
  const registerPaginatedListTool = <TInput, TItem extends object>(args: {
    id: string
    description: string
    schema: z.ZodType<TInput>
    body: (input: TInput) => Promise<TItem[]>
    project: (item: TItem) => object
    keyOf: (item: TItem) => string | number | null
    itemKey: string
    /** Row cap for a call with no `limit`/`cursor` (default: unbounded). */
    defaultLimit?: number
    /** Add `total` to the no-`limit`/`cursor` wrapper too (default off). */
    includeTotal?: boolean
  }): void => {
    registerBuiltinTool<TInput, TItem[]>(server, {
      id: args.id,
      description: args.description,
      inputSchema: args.schema,
      handler: (input) => args.body(input),
      transformers: [
        catchErrors(),
        paginated({
          project: args.project,
          keyOf: args.keyOf,
          maxLimit: 200,
          itemKey: args.itemKey,
          ...(args.defaultLimit !== undefined ? { defaultLimit: args.defaultLimit } : {}),
          ...(args.includeTotal ? { includeTotal: true } : {}),
        }),
      ],
    })
  }

  // Delegate the agent-family tools to the dedicated module.
  registerAgentTools(server, opts)

  // The lineage-handover verbs (`session_adopt`) - the explicit succession
  // surface. Root-only in practice: a scoped orchestrator's tool subset
  // (`toolSubset`) does not name `session_adopt`, so a child session can
  // never adopt its siblings.
  registerLineageTools(server, {
    registry: opts.registry,
    ...(opts.callerScope ? { callerScope: opts.callerScope } : {}),
    ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
  })

  // ── session_list (canonical lister) ──────────────────────────
  // Migrated onto the AIP contract layer (defineTool + implementTool +
  // toMcpTool) as the proof-of-concept for the ToolTransformer mechanism:
  // the pagination/compact/fields concerns are now applied by the
  // `paginated()` transformer at registration instead of hand-rolled in
  // the handler. Observable behavior is unchanged.
  //
  // No conditional-GET / strong-etag support here, unlike `GET /sessions`
  // (http-server.ts) — `registerBuiltinTool`'s handler only ever receives
  // the validated input (see register-builtin-tool.ts), with no access to
  // the underlying request/response, and MCP's `tools/call` has no 304
  // concept: every call is a fresh JSON-RPC result. A poller that wants the
  // byte savings has to go through the REST route instead.
  const sessionListSchema = z.object({
    kind: z
      .enum(["terminal", "agent-cli", "command", "external", "all"])
      .optional()
      .describe("terminal | agent-cli | command | external | all (default: terminal + agent-cli)."),
    includeExternal: z
      .boolean()
      .optional()
      .describe("Also include `external` (Claude Desktop) rows. Default false."),
    includeCommands: z
      .boolean()
      .optional()
      .describe("Also include `command` rows. Default false."),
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
    withMemory: z
      .boolean()
      .optional()
      .describe("Add `rssBytes` (process-tree RSS) to live sessions. Default false."),
    includeCold: z
      .boolean()
      .optional()
      .describe("Also serve `cold` history dropped from the registry at boot. Default false."),
    collapseLineage: z
      .boolean()
      .optional()
      .describe("Collapse restart/continue-fresh/handover chains to their live tail. Default false."),
    stats: statsParamSchema.describe("Per-live-session resource stats; `true` = summary, `\"full\"` = every process."),
    operatorDigests: z
      .record(z.string(), z.string())
      .optional()
      .describe("Operator digests keyed by ref; differing rows get `operatorStale: true`."),
    ...sessionListFilterShape,
    ...pageParamsShape,
  })
  type SessionListInput = z.infer<typeof sessionListSchema>

  registerBuiltinTool<SessionListInput, Array<Omit<SessionDescriptor, "ptyResumeEnv">>>(server, {
    id: "session_list",
    description: "List sessions (agent-CLI and terminal/PTY), newest activity first, compact by default. " +
      "Filter (`q`, `excludeNoise`, `rootOnly`, …) and/or pass `limit`; `ids:[...]` reads known sessions. " +
      "Detail: tool_help {name:\"session_list\"}; ranked search: `session_search`.",
    inputSchema: sessionListSchema,
    handler: async (input) => {
      // Narrow one row set through every structural + caller filter, newest
      // activity first. Live registry rows AND cold (on-disk) rows go
      // through the SAME function, so a cold row can never be wider than a
      // live one would be under identical input.
      const { parentSessionId, ...filterRest } = pickSessionListFilters(input)
      const filters = {
        ...filterRest,
        ...(parentSessionId
          ? { parentSessionId: registry.findByIdOrName(parentSessionId)?.id ?? parentSessionId }
          : {}),
      }
      const narrow = (inputRows: readonly SessionDescriptor[]): SessionDescriptor[] => {
        let narrowed = [...inputRows]
        if (!input.includeArchived) {
          narrowed = narrowed.filter(s => !s.archived)
        }
        if (input.kind && input.kind !== "all") {
          narrowed = narrowed.filter(s => s.kind === input.kind)
        } else if (!input.includeCommands) {
          // Default view = live-able sessions only. `kind:"command"` rows are
          // a shell-execution LOG (already reachable via `command_list` / an
          // explicit `kind:"command"` filter), not resumable sessions — left
          // in, hundreds of finished-command rows bury the real agent/PTY
          // sessions this tool exists to surface.
          narrowed = narrowed.filter(s => s.kind !== "command")
        }
        // Inbox-only external rows are not agents; they never appear in this list.
        if (input.kind !== "external" && !input.includeExternal) {
          narrowed = narrowed.filter(s => s.kind !== "external")
        }
        if (input.status) {
          narrowed = narrowed.filter(s => s.status === input.status)
        } else if (input.onlyAlive) {
          narrowed = narrowed.filter(
            s => s.status === "running" || s.status === "starting",
          )
        }
        narrowed = applySessionListFilters(narrowed, filters)
        const sorted = sortNewestActivityFirst(narrowed)
        return input.collapseLineage ? collapseLineageChains(sorted) : sorted
      }
      // Always pull the FULL list (archived included) — subtree scoping
      // below needs every row to keep the parent→child graph connected
      // (an archived ancestor excluded from the base list would silently
      // orphan its non-archived descendants from `collectSubtree`'s BFS).
      // The archived-hide is applied inside `narrow`, per `input.includeArchived`.
      let rows = registry.list({ includeArchived: true })
      // Subtree scoping (WP4): on the scoped sub-gateway a child
      // orchestrator only sees the sessions in its own subtree, never
      // the whole daemon.
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      // Narrow + order BEFORE the per-row `ps` sampling below, so
      // `withMemory`/`stats` only pay for rows that survive.
      rows = narrow(rows)

      // ── cold fallback ──────────────────────────────────────────
      // `HISTORY_CAP` bounds what the registry holds at boot; the rows it
      // dropped are still on disk (sidecar + transcript). Two ways in:
      // explicitly (`includeCold`), or implicitly when a `q` matches
      // NOTHING live — the caller is looking for history, and an empty
      // page is a worse answer than the session they remember. Cold rows
      // are terminal records (`cold: true`, no pid) and are dropped for
      // any id the registry already holds.
      const query = input.q?.trim() ?? ""
      const wantCold =
        input.includeCold === true ||
        (query !== "" && rows.length === 0) ||
        rows.length < new Set(toList(filters.ids)).size
      // A scope-filtered caller has no way to verify a cold row's subtree
      // membership (its parent chain may not be held by the registry
      // either), so it never sees cold rows.
      if (wantCold && !callerScope) {
        const held = new Set(registry.list({ includeArchived: true }).map(s => s.id))
        const cold = coldSessionRows(registry.transcriptBaseDir).filter(s => !held.has(s.id))
        rows = narrow([...rows, ...cold])
      }

      if (input.kind === "external" || input.includeExternal) {
        const ids = rows.filter(s => s.kind === "external" && s.id.startsWith("cc:")).map(s => s.id)
        if (ids.length > 0) {
          const info = await describeDesktopRows(ids, opts.desktopListOptions)
          rows = rows.map(s => (info.has(s.id) ? ({ ...s, desktop: info.get(s.id) } as SessionDescriptor) : s))
        }
      }
      if (input.withMemory) {
        const live = rows.filter(
          (s): s is SessionDescriptor & { pid: number } =>
            typeof s.pid === "number" && (s.status === "running" || s.status === "starting"),
        )
        if (live.length > 0) {
          const rssByPid = await processTreeRss(live.map(s => s.pid))
          rows = rows.map(s => {
            const rssBytes = typeof s.pid === "number" ? rssByPid.get(s.pid) : undefined
            return rssBytes !== undefined ? { ...s, rssBytes } : s
          })
        }
      }
      const statsDetail = statsDetailOf(input.stats)
      if (statsDetail) {
        rows = await withSessionStats(
          rows,
          registry.list({ includeArchived: true }),
          statsDetail,
          opts.processStats,
        )
      }
      if (input.operatorDigests) {
        const currentByOperator = new Map(
          Object.entries(input.operatorDigests).map(([ref, digest]) => [canonicalOperatorRef(ref) ?? ref, digest]),
        )
        rows = rows.map(s => {
          if (!s.operator) return s
          const stale = operatorDigestStale(
            s.operatorDigest,
            currentByOperator.get(canonicalOperatorRef(s.operator) ?? s.operator),
          )
          return stale === undefined ? s : { ...s, operatorStale: stale }
        })
      }
      return rows.map(publicSessionDescriptor)
    },
    transformers: [
      catchErrors(),
      paginated({
        project: compactSessionItem,
        keyOf: s => s.id,
        maxLimit: 200,
        itemKey: "sessions",
        includeTotal: true,
        // An unpaged call used to return every row (412 KB with ~1k rows).
        // Cap it at the documented default page and hand back `nextCursor`.
        defaultLimit: 50,
      }),
    ],
  })

  // ── session_search ───────────────────────────────────────────────
  // The CLI's `agentproto sessions find <query>` as an MCP verb. Same filters
  // (case-insensitive id-prefix/label/title/cwd/workspaceSlug, optional exact
  // status, default 20 results) and the SAME compact per-item shape as
  // `session_list`, so a caller can pipe a hit straight into `session_recap`.
  // Answers from the live registry (which the index sidecar mirrors) so it is
  // instant even on a store with thousands of rows.
  const sessionSearchSchema = z.object({
    query: z
      .string()
      .describe(
        "Case-insensitive substring to match: a session id PREFIX, or a " +
          "substring of label, title, cwd, or workspace slug. Empty matches all.",
      ),
    status: z
      .enum(["starting", "running", "exited", "killed", "error"])
      .optional()
      .describe("Filter by exact status."),
    includeCold: z
      .boolean()
      .optional()
      .describe(
        "Also search COLD history — sessions the registry dropped at boot " +
          "(`HISTORY_CAP`) whose transcripts are still on disk (terminal records, " +
          "flagged `cold: true`). Implied when the query matches nothing live.",
      ),
    ...pageParamsShape,
  })
  type SessionSearchInput = z.infer<typeof sessionSearchSchema>

  registerBuiltinTool<SessionSearchInput, Array<Omit<SessionDescriptor, "ptyResumeEnv">>>(server, {
    id: "session_search",
    description:
      "Find sessions by a case-insensitive query across id prefix, label, title, cwd and " +
      "workspace slug — the daemon-side twin of `agentproto sessions find <query>`. " +
      "Optional `status` filters to an exact lifecycle status; `limit` (default 20) caps " +
      "the result and `cursor` pages through it. Hits include COLD history (sessions the " +
      "registry dropped at boot but whose transcripts are still on disk — terminal records, " +
      "flagged `cold: true`). Each hit uses the same compact shape as `session_list`. " +
      "Read-only; use `session_recap` on a hit to see where that session stopped.",
    inputSchema: sessionSearchSchema,
    handler: async input => {
      let rows = registry.list({ includeArchived: true })
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      rows = rows.filter(s => matchesSessionQuery(s, input.query))
      if (input.status) rows = rows.filter(s => s.status === input.status)
      // Cold fallback — same rule as `session_list`: search is where you go
      // for a session you remember, and "the registry dropped it at boot"
      // is not an acceptable answer while its transcript is still on disk.
      // Consulted when the live query matched NOTHING (or explicitly, via
      // `includeCold`), never merged into a non-empty live result — cold
      // rows are terminal records, and a rescue is not a ranking input.
      // Live rows always win on a duplicate id; a scope-filtered caller
      // never sees cold rows (see session_list's docblock).
      const wantCold = input.includeCold === true || rows.length === 0
      if (wantCold && !callerScope) {
        const held = new Set(registry.list({ includeArchived: true }).map(s => s.id))
        const cold = coldSessionRows(registry.transcriptBaseDir)
          .filter(s => !held.has(s.id))
          .filter(s => matchesSessionQuery(s, input.query))
          .filter(s => (input.status ? s.status === input.status : true))
        rows = rows.concat(cold)
      }
      rows = rows.sort((a, b) => (b.lastActivityAt ?? b.startedAt).localeCompare(a.lastActivityAt ?? a.startedAt))
      // Pre-slice ONLY for the default (no `limit`, no `cursor`) call, which
      // documents 20 results. With `limit`/`cursor` the `paginated`
      // transformer owns the window — slicing here first would index the
      // cursor into a truncated array and make every page after the first
      // come back empty.
      if (input.limit === undefined && input.cursor === undefined) {
        rows = rows.slice(0, INDEX_DEFAULT_LIMIT)
      }
      return rows.map(publicSessionDescriptor)
    },
    transformers: [
      paginated({
        project: compactSessionItem,
        keyOf: s => s.id,
        maxLimit: 200,
        itemKey: "sessions",
      }),
    ],
  })

  // ── session_recap ────────────────────────────────────────────────
  // The CLI's `agentproto sessions recap <id>` as an MCP verb. One glance at
  // "where did we stop": the last K user prompts (with timestamps), the final
  // assistant text of the last turn, and the session's meta (status/alive,
  // model, adapter, cwd, parent, children, cost, queued prompts). Backed by
  // the index sidecar plus a BOUNDED tail read of events.jsonl (seek from
  // end, ≤256KB) — never a whole-file load. Unknown id refuses gracefully.
  registerBuiltinTool<
    { id: string; last?: number },
    ReturnType<typeof buildSessionRecap>
  >(server, {
    id: "session_recap",
    description:
      "One-glance \"where did we stop\" for a session: the last K user prompts with " +
      "timestamps, the final assistant text of the last turn, and meta (status/alive, " +
      "model, adapter, cwd, parent, child ids, cost, queued prompts). Reads the session's " +
      "index sidecar plus a bounded tail of its transcript — never the whole file. Use it " +
      "to resume an interrupted session by id (find the id with `session_search`).",
    inputSchema: z.object({
      id: z.string().min(1).describe("Session id or name — from `session_list`/`session_search`."),
      last: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("How many recent user prompts to include (default 8)."),
    }),
    handler: async input => {
      const resolved =
        registry.findByIdOrName(input.id) ??
        // Cold rescue: a hit found via `session_search`'s cold fallback has
        // no registry row, but its sidecar + transcript are enough for a
        // recap (`desc` is only ever read for id/meta below).
        coldSessionDescriptor(input.id, registry.transcriptBaseDir)
      if (!resolved) throw new Error(`session_recap: no session "${input.id}"`)
      const desc = registry.get(resolved.id) ?? resolved
      const baseDir = registry.transcriptBaseDir
      const index = readSessionIndex(desc.id, baseDir)
      const entry = indexEntryFromDescriptor(desc, {
        ...(index?.lastUserPrompt ? { lastUserPrompt: index.lastUserPrompt } : {}),
        ...(index?.lastOutputText ? { lastOutputText: index.lastOutputText } : {}),
      })
      const children = registry
        .list({ includeArchived: true })
        .filter(s => s.parentSessionId === desc.id)
        .map(s => s.id)
      return buildSessionRecap({
        entry,
        eventsPath: sessionEventsPath(desc.id, baseDir),
        last: input.last ?? 8,
        children,
        ...(desc.queuedPrompts !== undefined ? { queuedPrompts: desc.queuedPrompts } : {}),
        ...(desc.pendingPrompts?.length ? { pendingPrompts: desc.pendingPrompts } : {}),
      })
    },
    transformers: [catchErrors()],
  })

  // ── session_stats ────────────────────────────────────────────────
  // The host-level companion to `session_list({stats})`: who is eating RAM /
  // CPU right now, per session, plus the buckets a per-session view can't
  // show (the daemon itself, worktree provisioning not yet attached to a
  // session, agentproto-looking orphans of dead sessions) and the host's load
  // + free memory. Read-only: orphans are reported, never killed.
  registerBuiltinTool<
    { detail?: "summary" | "full"; fresh?: boolean },
    Awaited<ReturnType<typeof buildLabeledStatsReport>>
  >(server, {
    id: "session_stats",
    description:
      "Resource usage per session, sampled from the OS process table: RSS bytes, %CPU, " +
      "process count and top commands by RSS for every live session, sorted by RSS " +
      "(each row labelled with the session's `label`/`name`), plus `daemon` " +
      "(the daemon process + its own children), `provisioning` (worktree setup " +
      "work such as `pnpm install` not yet attached to a session, with `inFlight` " +
      "provisions), `orphans` (processes that look agentproto-owned but belong to " +
      "no live session - reported only, never killed), `totals`, and `host` " +
      "(load average, free/total memory). `detail:\"full\"` adds every process " +
      "(pid, command, RSS, CPU, elapsed) per row. Cached ~3s; `fresh:true` " +
      "forces a new sample. A subtree-scoped caller sees only its own sessions " +
      "(no daemon/provisioning/orphan buckets).",
    inputSchema: z.object({
      detail: z.enum(["summary", "full"]).optional().describe('Default "summary".'),
      fresh: mcpBool.optional().describe("Bypass the ~3s cache and sample now."),
    }),
    handler: async input => {
      const all = registry.list({ includeArchived: true })
      const visible = callerScope
        ? collectSubtree(callerScope.ownerSessionId, all)
        : undefined
      return buildLabeledStatsReport({
        sessions: all,
        ...(input.detail ? { detail: input.detail } : {}),
        ...(input.fresh ? { fresh: true } : {}),
        ...(visible ? { visible } : {}),
        ...(opts.processStats ? { service: opts.processStats } : {}),
      })
    },
    transformers: [catchErrors()],
  })

  // ── sessions_report ──────────────────────────────────────────────
  // "How did the fleet behave over the last 12h" — counts by harness/model,
  // status + end-reason breakdown, total/average wall-clock duration,
  // tokens/cost (subscription vs api-key when resolvable), PRs opened,
  // top-N costliest/longest sessions, currently-active sessions, and
  // keepAlive "permanent" agents. Merges the live registry with cold
  // on-disk rows (`session-cold-list.ts`) so a busy host's `HISTORY_CAP`
  // doesn't silently undercount. Same report `GET /sessions/report` returns.
  registerBuiltinTool<
    { since?: string; topN?: number },
    ReturnType<typeof buildSessionReportFromRegistry>
  >(server, {
    id: "sessions_report",
    description:
      "Fleet-wide session stats over a start-time window (default last 12h): " +
      "counts by harness and model, status + end-reason breakdown, total/average " +
      "wall-clock duration, tokens and estimated cost (split subscription vs " +
      "api-key billing when the session's resolved auth mode says so), PRs opened " +
      "by in-window sessions, the top-N costliest and top-N longest-running " +
      "sessions, every currently-active session, and every alive `keepAlive` " +
      "\"permanent\" agent (the latter two are NOT window-filtered — they answer " +
      "\"what's true right now\"). On the scoped orchestrator gateway it is " +
      "subtree-scoped — a child orchestrator only sees sessions it (transitively) " +
      "spawned.",
    inputSchema: z.object({
      since: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Window start: ISO-8601 instant or a relative age like \"30m\", \"12h\", " +
            "\"7d\", \"2w\". Default \"12h\".",
        ),
      topN: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("How many rows in `topByCost`/`topByDuration`. Default 5."),
    }),
    handler: async input => {
      let onlyIds: Set<string> | undefined
      if (callerScope) {
        onlyIds = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
      }
      return buildSessionReportFromRegistry(registry, {
        since: input.since ?? "12h",
        ...(input.topN !== undefined ? { topN: input.topN } : {}),
        ...(onlyIds ? { onlyIds } : {}),
      })
    },
    transformers: [catchErrors()],
  })

  // ── host_load ────────────────────────────────────────────────────
  // Host-wide load: loadavg vs cores, CPU split, RAM/swap, per-disk IO, the
  // heaviest processes with their owning session, and WARNINGS (swap
  // pressure, old busy orphans, deleted-cwd loops, filesystem-wide scans,
  // duplicate servers on a port). Read-only; nothing here kills anything.
  registerBuiltinTool<{ detail?: "summary" | "full"; fresh?: boolean; budgetMs?: number }, HostLoadReport>(server, {
    id: "host_load",
    description:
      "Host-level load report: load average vs core count, CPU user/sys/idle, RAM " +
      "(used/wired/compressor/free) and swap, per-disk transfers/s + MB/s, the top 10 " +
      "processes by CPU and by memory footprint (compressed pages included on macOS) " +
      "each tagged with its owning session (`session`/`daemon`/`provisioning`/" +
      "`orphan`/`system`/`other`), and `warnings` (swap > 50%, orphaned processes " +
      "older than 30 min that are busy or serving, deleted-cwd processes, " +
      "filesystem-wide `find`/`bfs`/`du` scans, several servers on one port, load > " +
      "4x cores). `detail:\"full\"` adds a per-session rollup and every process. " +
      "Bounded to ~2s: a probe that is slow or unavailable is named in `partial` and " +
      "the rest still ships (raise `budgetMs` to give the macOS `top` footprint " +
      "probe longer on a saturated host). Cached ~2s; `fresh:true` resamples. Never " +
      "needs sudo. A subtree-scoped caller sees host metrics plus only its own " +
      "sessions' processes.",
    inputSchema: z.object({
      detail: z.enum(["summary", "full"]).optional().describe('Default "summary".'),
      fresh: mcpBool.optional().describe("Bypass the ~2s cache and sample now."),
      budgetMs: z.coerce
        .number()
        .int()
        .min(300)
        .max(60_000)
        .optional()
        .describe("Time budget for the sample in ms (default 1900)."),
    }),
    handler: async input => {
      const all = registry.list({ includeArchived: true })
      const visible = callerScope ? collectSubtree(callerScope.ownerSessionId, all) : undefined
      return (opts.hostLoad ?? getHostLoadService()).report(all, {
        ...(input.detail ? { detail: input.detail } : {}),
        ...(input.fresh ? { fresh: true } : {}),
        ...(input.budgetMs ? { budgetMs: input.budgetMs } : {}),
        ...(visible ? { visible } : {}),
      })
    },
    transformers: [catchErrors()],
  })

  // ── session_continue_interrupted ─────────────────────────────────
  // Manual twin of `daemon.continueInterruptedOnBoot` — see
  // continue-interrupted.ts for eligibility. Dry-run by default: the first
  // call is a look, not a send.
  server.tool(
    "session_continue_interrupted",
    "List the sessions the LAST daemon restart cut off mid-turn " +
      "(`interrupted: true`) and — with `dryRun: false` — send each a one-shot " +
      "\"continue\" prompt (the interrupted prompt itself is never re-run). " +
      "Goes through the normal prompt path, so a dead-but-resumable session " +
      "resumes in place first. Skips sessions that aren't interrupted, were " +
      "interrupted by an older restart, aren't resumable, hit the resume " +
      "attempt cap, are already busy, or whose cwd no longer exists. Returns a per-session outcome " +
      "(`eligible` on a dry run, else `sent`/`skipped` with a reason/`failed`).",
    {
      dryRun: mcpBool
        .optional()
        .describe("Default true: only report what would be sent. Pass false to send."),
      ids: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Restrict to these sessions (id or name). Omitted ⇒ every session " +
            "interrupted by the last restart.",
        ),
      prompt: z
        .string()
        .optional()
        .describe("Custom continue prompt. Omitted ⇒ a default telling the agent " +
          "its turn was cut off by a restart and to check the state on disk."),
    },
    async input => {
      const subtree = callerScope
        ? collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        : undefined
      const result = await continueInterruptedSessions({
        registry,
        mode: "manual",
        dryRun: input.dryRun ?? true,
        ...(input.ids
          ? { ids: input.ids.map(ref => registry.findByIdOrName(ref)?.id ?? ref) }
          : {}),
        ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
        ...(subtree ? { visible: (d: SessionDescriptor) => subtree.has(d.id) } : {}),
      })
      return { content: [{ type: "text", text: JSON.stringify(result) }] }
    },
  )

  // ── session_usage ────────────────────────────────────────────────
  server.tool(
    "session_usage",
    "Return the usage accounting for one session — model, cumulative cost " +
      "(USD), input/output token counts, and the latest context-window size / " +
      "tokens-in-context. `source` says where `costUsd` came from: `adapter` " +
      "(the adapter's own usage reader, e.g. hermes state.db, or a usage_update " +
      "cost block), `computed` (tokens priced against agentproto's in-repo LLM " +
      "catalog), `no-pricing` (tokens present but the model isn't in the catalog " +
      "— cost is deliberately omitted, never fabricated), or `none` (nothing " +
      "measured). Also reports `cacheReadTokens` / `cacheWriteTokens` / " +
      "`reasoningTokens` where the adapter exposes them, plus `turns`, " +
      "`toolCalls`, `durationMs` (time inside turns). Absent fields are " +
      "omitted rather than zeroed. `includeSubtree: true` returns " +
      "`{ sessionId, self, subtree, children }` instead: `subtree` sums cost + " +
      "tokens (including the cache / reasoning split) over this session and " +
      "everything it (transitively) spawned, `children` lists the direct " +
      "children with their own cost/tokens and cache split. Same " +
      "lookup as `session_list` / `session_restart` (by id or name).",
    {
      ...sessionRefSchema(z),
      includeSubtree: z
        .boolean()
        .optional()
        .describe(
          "Also roll usage up over every session this one (transitively) spawned. " +
            "Totals only sum sessions that report a field; a field no session " +
            "reports is omitted.",
        ),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirror session_restart — a scoped orchestrator
      // only sees usage for sessions in its own subtree. Full list
      // (includeArchived) so an archived ancestor doesn't sever the
      // parent→child graph collectSubtree's BFS walks.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(desc.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_usage: session "${desc.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only inspect sessions it (transitively) spawned.",
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      if (input.includeSubtree) {
        const rollup = rollupSessionSubtree(desc, registry.list({ includeArchived: true }))
        return {
          content: [
            { type: "text", text: JSON.stringify({ sessionId: desc.id, ...rollup }) },
          ],
        }
      }
      const usage = projectSessionUsage(desc)
      return {
        content: [
          { type: "text", text: JSON.stringify({ sessionId: desc.id, ...usage }) },
        ],
      }
    },
  )

  // ── session_screencast_frame ────────────────────────────────────
  // Read-only, risk level 0, idempotent: never starts a recording. The reader
  // is the daemon's single instance (shared with the HTTP route) so the frame
  // cache and the 2-capture cap are not split. Not in any agent-scoped
  // profile; a caller session (`callerSessionId`, or a scoped orchestrator's
  // owner) may only read its own tab.
  server.registerTool(
    "session_screencast_frame",
    {
      description:
        "Return the current frame of one session's own open browser tab as a single " +
        "MCP image (JPEG), the same frame `GET /sessions/:id/screencast.jpg` serves. " +
        "Read-only: it never starts a recording. When the session has no open tab " +
        "(or the browser cannot be reached) the result is an error with one fixed " +
        "message that does not say which. Frames are cached ~800 ms, so poll no " +
        "faster than about every 1.5 s. An agent session may only ask for its own " +
        "`sessionId`.",
      inputSchema: {
        sessionId: z.string().min(1).describe("The session whose browser tab to capture."),
      },
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ sessionId }) => {
      const miss = {
        content: [{ type: "text" as const, text: SESSION_SCREENCAST_NO_FRAME_MESSAGE }],
        isError: true,
      }
      const caller = effectiveCallerSessionId(callerScope, callerSessionId)
      if (caller !== undefined && caller !== sessionId) {
        return {
          content: [
            {
              type: "text" as const,
              text: "session_screencast_frame: a session can only read its own browser tab.",
            },
          ],
          isError: true,
        }
      }
      try {
        const outcome = await opts.sessionScreencast?.read(sessionId)
        if (!outcome?.ok) return miss
        return {
          content: [
            {
              type: "image" as const,
              data: outcome.bytes.toString("base64"),
              mimeType: outcome.mimeType,
            },
          ],
        }
      } catch {
        return miss
      }
    },
  )

  // ── session_transcript ──────────────────────────────────────────
  server.tool(
    "session_transcript",
    "Return one session's conversation transcript, the actual messages the " +
      "daemon records for every session (local or sandbox). Unlike " +
      "`session_list` / `session_context_status` (which only know a session " +
      "exists) or `summarize_session` (one last line), this serves the turns: " +
      "each message carries `role` (user / assistant / system / tool), `text`, " +
      "and `toolCalls` (where present). Uses the SAME normalised read path as " +
      "`agentproto sessions export` / the `/sessions/:id/export` route, so the " +
      "shape matches. Reads from disk (never mutates anything); returns an " +
      "empty `messages` array when no transcript exists. `limit` keeps at most " +
      "N messages from the end, still in chronological order (the most recent exchange survives). Same lookup " +
      "+ owner scope as `session_usage` / `session_restart` (by id or name).",
    {
      ...sessionRefSchema(z),
      limit: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Keep at most N messages, taken from the END of the transcript " +
            "(the most recent N, returned in chronological order). Omit for the whole conversation.",
        ),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(desc.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_transcript: session "${desc.id}" is not in your subtree, ` +
                    "a scoped orchestrator can only inspect sessions it (transitively) spawned.",
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const { exportDaemonEventsSession } = await import("./transcript-export.js")
      let session
      try {
        session = await exportDaemonEventsSession(desc.id, desc)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        // Only "no events.jsonl" (the exporter's ENOENT case) is a genuinely
        // empty transcript; anything else (permissions, wrong dir, ...) is a
        // real failure and must not masquerade as an empty session.
        if (/no events\.jsonl for session/.test(message)) {
          session = { messages: [] as unknown[] }
        } else {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: `session_transcript: failed to read transcript for "${desc.id}": ${message}`,
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const messages = input.limit && input.limit > 0 && session.messages.length > input.limit
        ? session.messages.slice(-input.limit)
        : session.messages
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ sessionId: desc.id, count: messages.length, messages }),
          },
        ],
      }
    },
  )

  // ── session_context_status ───────────────────────────────────────
  server.tool(
    "session_context_status",
    "Return the context-continuity status for one session — current context " +
      "percentage, resolved policy thresholds, and the next automatic action " +
      "(warn / compact / continue-fresh / hard-stop). Also reports the " +
      "ABSOLUTE autocompact threshold (`autoCompactAtTokens`, tokens; " +
      "window-independent, unlike the percentages) and whether the session " +
      "is currently above it (`autoCompactAboveThreshold`).",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(desc.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_context_status: session "${desc.id}" is not in your subtree.`,
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const policy = desc.contextContinuity ?? {
        mode: "ask",
        warnAtPct: 55,
        compactAtPct: 65,
        continueFreshAtPct: 75,
        hardStopAtPct: 90,
        goal: true,
        plan: true,
        decisions: true,
        changedFiles: true,
        gitStatus: true,
        tests: true,
        errors: true,
        risks: true,
        nextStep: true,
        config: true,
        label: "ask",
      }
      const status = computeContextContinuityStatus(
        desc.id,
        policy,
        desc.contextSize,
        desc.contextUsed,
      )
      return {
        content: [{ type: "text", text: JSON.stringify(status) }],
      }
    },
  )

  // ── transcript_search / transcript_read ───────────────────────────
  // Conversation resumption: after a restart (or a continue-fresh
  // handoff) the history a session is carrying on lives in its
  // PREDECESSORS' transcripts. These two tools look back along the
  // lineage and return DATED EXCERPTS, never a whole transcript.
  const resolveTranscriptTarget = (
    input: SessionRefInput,
  ): { desc?: SessionDescriptor; error?: string } => {
    const desc = resolveSessionDesc(registry, input)
    if (desc) return { desc }
    // A ref that was given but does not resolve is an error, never a silent
    // fall back on the caller's own session (that would answer a question
    // about another session with the caller's history).
    const ref = sessionRefQuery(input)
    if (ref) return { error: `no session "${ref}" found` }
    const fallback = callerSessionId
      ? registry.get(callerSessionId)
      : undefined
    if (fallback) return { desc: fallback }
    return {
      error:
        "no session given and no calling session to fall back on. Pass " +
        "`sessionId` (or `idOrName` / `slug`) of the session to look back from.",
    }
  }

  const transcriptChainFor = (desc: SessionDescriptor) => {
    const baseDir = registry.transcriptBaseDir
    const byId = new Map<string, SessionDescriptor>()
    for (const row of registry.list({ includeArchived: true })) byId.set(row.id, row)
    const chain = buildTranscriptChain(desc.id, id => byId.get(id))
    const nodes = chain.map(node => {
      const row = byId.get(node.sessionId)
      const path = row?.eventsPath ?? sessionEventsPath(node.sessionId, baseDir)
      return { ...node, path }
    })
    return nodes
  }

  server.tool(
    "transcript_search",
    "Search the transcripts of a session AND its predecessors (the restart / " +
      "continue-fresh lineage) for a query, and return DATED EXCERPTS (one " +
      "bounded snippet per hit, never a whole file. Use it to recover what " +
      "was said before a restart: the chain is walked from the session " +
      "through `resumedFrom` / `continuedFrom` / `succeeds` links, so a " +
      "resumed session can find its own earlier history.",
    {
      ...sessionRefSchema(z),
      query: z
        .string()
        .min(1)
        .describe("The text to look for (case-insensitive substring match)."),
      maxResults: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Maximum hits (default 10, max 50)."),
      excerptChars: z
        .number()
        .int()
        .min(80)
        .max(4000)
        .optional()
        .describe("Characters per excerpt (default 600, max 4000)."),
      totalChars: z
        .number()
        .int()
        .min(200)
        .max(100000)
        .optional()
        .describe("Total characters returned (default 20000, max 100000)."),
    },
    async input => {
      const target = resolveTranscriptTarget(input)
      if (!target.desc) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error:
                  target.error ??
                  "no session given. Pass `sessionId` (or `idOrName` / `slug`).",
              }),
            },
          ],
          isError: true,
        }
      }
      const nodes = transcriptChainFor(target.desc)
      const maxResults = clampMaxResults(input.maxResults)
      const excerptChars = clampExcerptChars(input.excerptChars)
      const totalChars = clampTotalChars(input.totalChars)
      const hits: TranscriptHit[] = []
      let spent = 0
      let truncated = false
      for (const node of nodes) {
        if (hits.length >= maxResults || spent >= totalChars) {
          truncated = true
          break
        }
        const result = await searchTranscriptFile(node.path, node.sessionId, {
          query: input.query,
          maxResults: maxResults - hits.length,
          excerptChars,
          totalChars: totalChars - spent,
        })
        // The per-file reader floors its budget at 200 chars, so the total
        // cap is enforced here too: a hit past it ends the walk.
        let overBudget = false
        for (const hit of result.hits) {
          if (spent + hit.excerpt.length > totalChars) {
            overBudget = true
            break
          }
          spent += hit.excerpt.length
          hits.push(hit)
        }
        if (result.truncated || overBudget) truncated = true
        if (overBudget) break
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              sessionId: target.desc.id,
              query: input.query,
              chain: nodes.map(n => ({ sessionId: n.sessionId, ...(n.via ? { via: n.via } : {}), depth: n.depth })),
              hits,
              truncated,
            }),
          },
        ],
      }
    },
  )

  server.tool(
    "transcript_read",
    "Read DATED EXCERPTS from the transcripts of a session and its " +
      "predecessors (the restart / continue-fresh lineage). Bounded: a " +
      "record cap, a per-excerpt cap and a total character cap, never a " +
      "whole transcript. Optionally filtered by a query.",
    {
      ...sessionRefSchema(z),
      query: z
        .string()
        .min(1)
        .optional()
        .describe("Only return excerpts whose text contains this (case-insensitive)."),
      since: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "Only records with a sequence number above this cursor, in the " +
            "target session's own transcript (sequence numbers are per file; " +
            "predecessors are read from their start).",
        ),
      maxRecords: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Maximum excerpts (default 10, max 50)."),
      excerptChars: z
        .number()
        .int()
        .min(80)
        .max(4000)
        .optional()
        .describe("Characters per excerpt (default 600, max 4000)."),
      totalChars: z
        .number()
        .int()
        .min(200)
        .max(100000)
        .optional()
        .describe("Total characters returned (default 20000, max 100000)."),
    },
    async input => {
      const target = resolveTranscriptTarget(input)
      if (!target.desc) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error:
                  target.error ??
                  "no session given, pass `sessionId` (or `idOrName` / `slug`).",
              }),
            },
          ],
          isError: true,
        }
      }
      const nodes = transcriptChainFor(target.desc)
      const maxRecords = clampMaxResults(input.maxRecords)
      const excerptChars = clampExcerptChars(input.excerptChars)
      const totalChars = clampTotalChars(input.totalChars)
      const excerpts: TranscriptExcerpt[] = []
      let spent = 0
      let truncated = false
      for (const node of nodes) {
        if (excerpts.length >= maxRecords || spent >= totalChars) {
          truncated = true
          break
        }
        // `since` is a sequence cursor, and sequence numbers are per
        // transcript file: it only means something for the target session's
        // own transcript, never for a predecessor's.
        const since = node.sessionId === target.desc.id ? input.since : undefined
        const result = await readTranscriptFile(node.path, node.sessionId, {
          ...(input.query !== undefined ? { query: input.query } : {}),
          ...(since !== undefined ? { since } : {}),
          maxRecords: maxRecords - excerpts.length,
          excerptChars,
          totalChars: totalChars - spent,
        })
        let overBudget = false
        for (const excerpt of result.excerpts) {
          if (spent + excerpt.excerpt.length > totalChars) {
            overBudget = true
            break
          }
          spent += excerpt.excerpt.length
          excerpts.push(excerpt)
        }
        if (result.truncated || overBudget) truncated = true
        if (overBudget) break
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              sessionId: target.desc.id,
              chain: nodes.map(n => ({ sessionId: n.sessionId, ...(n.via ? { via: n.via } : {}), depth: n.depth })),
              excerpts,
              truncated,
            }),
          },
        ],
      }
    },
  )

  // ── session_capabilities ─────────────────────────────────────────
  server.tool(
    "session_capabilities",
    "Return everything one session can do and has attached, in a single " +
      "read: harness slash commands (`commands`/`commandsSupported`), " +
      "modes/posture (`availableModes`/`posture`/`canonicalPostures`), " +
      "model/effort, mounted MCP servers (name/transport/ref only — never " +
      "headers/env/credentials), resolved skills, and permission-hold state " +
      "(`permissionHold`/`pendingPermissions`), and the derived `interception` " +
      "(whether the daemon can block before execution or only observe, for the " +
      "harness's own tool calls and per declared native hook event; a declared " +
      "capability, nothing is installed). Same lookup as `session_list` " +
      "/ `session_restart` (by id or name); the REST twin is " +
      "`GET /sessions/:id/capabilities`.",
    {
      ...sessionRefSchema(z),
      id: z
        .string()
        .min(1)
        .optional()
        .describe("Alias for `sessionId`."),
    },
    async input => {
      if (!input.sessionId && !input.idOrName && !input.slug && !input.id) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "missing sessionId (or id)" }) },
          ],
          isError: true,
        }
      }
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) },
          ],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(desc.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_capabilities: session "${desc.id}" is not in your subtree.`,
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      // `get()` (not `findByIdOrName`'s own stamping) is what freshens
      // `availableModes` from the live agent session — see `stampLiveModes`.
      const fresh = registry.get(desc.id) ?? desc
      const pendingPermissions = registry.listPendingPermissions({ sessionId: fresh.id }).length
      return {
        content: [
          { type: "text", text: JSON.stringify(buildSessionCapabilities(fresh, pendingPermissions, opts.mcpObservations?.get(fresh.id))) },
        ],
      }
    },
  )

  // ── session_commands ───────────────────────────────────────────
  // The harness's slash-command list, PAGE BY PAGE. `agent_start`'s compact
  // answer carries only `availableCommandsCount` + a `commandsRef` pointing
  // here; the raw list (60+ entries on a skill-heavy harness) never travels
  // inside a spawn answer again.
  //
  // Rows are COMPACT by default (`name`/`description`/`hint`/`scope`, the
  // exact fields the VS Code transcript panel reads); `full: true` adds the
  // harness' own `input` / `_meta` blobs back. `keyOf` is the command NAME,
  // so the cursor stays stable across calls.
  const sessionCommandsSchema = z.object({
    ...sessionRefSchema(z),
    name: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Keep only the commands whose name starts with this prefix (e.g. \"/sk\").",
      ),
    scope: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Keep only the commands with this exact scope (the harness' own " +
          "scope label, \"user\", \"project\", …).",
      ),
  })
  registerPaginatedListTool<z.infer<typeof sessionCommandsSchema>, SessionCommandItem>({
    id: "session_commands",
    description:
      "List the slash-commands a session's harness advertises, page by page " +
      "(limit/cursor). Rows are COMPACT by default (name/description/hint/" +
      "scope); `full: true` adds the harness' own input/_meta blobs. Filter " +
      "with `name` (prefix) and `scope`. `agent_start` returns the count " +
      "(`availableCommandsCount`) and a `commandsRef` pointing here.",
    schema: sessionCommandsSchema,
    body: async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        throw new Error(`no session "${sessionRefQuery(input)}" found`)
      }
      // Subtree scoping (WP4/WP5): same gate as session_capabilities /
      // session_queue_list, a scoped orchestrator only sees its own subtree.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(desc.id)) {
          throw new Error(`session "${desc.id}" is outside the caller's subtree`)
        }
      }
      // `get()` freshens the live read-surface stamps (availableCommands is
      // mirrored onto the descriptor by the ACP `available-commands` event).
      const fresh = registry.get(desc.id) ?? desc
      const prefix = input.name
      return (fresh.availableCommands ?? [])
        .filter(c => (prefix ? c.name.startsWith(prefix) : true))
        .filter(c => (input.scope ? c._meta?.scope === input.scope : true))
        .map(c => sessionCommandItem(c))
    },
    project: compactSessionCommandItem,
    keyOf: c => c.name,
    itemKey: "commands",
    defaultLimit: 50,
    includeTotal: true,
  })

  // ── session_checkpoint ───────────────────────────────────────────
  server.tool(
    "session_checkpoint",
    "Build and persist a structured context-continuity checkpoint for a " +
      "session. The checkpoint is a bounded handoff document saved next to " +
      "the session's events.jsonl; the original transcript is never discarded.",
    {
      ...sessionRefSchema(z),
      notes: z
        .string()
        .max(4000)
        .optional()
        .describe(
          "Operator notes to carry over verbatim in the checkpoint's `notes` " +
            "section — decisions, constraints, anything the next session must know."
        ),
      askSource: z
        .boolean()
        .optional()
        .describe(
          "Ask the live source session to summarise itself (goal, decisions, " +
            "tests, risks, next step) as a short handoff turn before the " +
            "checkpoint is built. Default true; ignored (falls back to " +
            "transcript extraction) when the session is dead, busy or doesn't " +
            "answer within ~60s. Set false to avoid sending the session a prompt."
        ),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      if (desc.kind !== "agent-cli") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `session "${desc.id}" is not an agent-cli session`,
              }),
            },
          ],
          isError: true,
        }
      }
      // No resolved policy: checkpointed under the defaults, as the HTTP route does.
      const { source, policy } = withContextPolicy(desc)
      const pct = computeContextPct(desc.contextSize, desc.contextUsed) ?? policy.continueFreshAtPct
      const checkpoint = await buildContextCheckpoint(source, {
        contextPct: pct,
        registry,
        sources: checkpointSources,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.askSource !== undefined ? { askSource: input.askSource } : {}),
      })
      await persistCheckpoint(checkpoint)
      registry.noteCheckpointWritten(desc.id)
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                sessionId: desc.id,
                checkpointId: checkpoint.checkpointId,
                checkpointPath: checkpoint.checkpointPath,
                schemaVersion: checkpoint.schemaVersion,
                contextPct: checkpoint.contextPct,
                nextAction: checkpoint.nextAction,
                handoffTurn: checkpoint.handoffTurn,
              },
              null,
              2,
            ),
          },
        ],
      }
    },
  )

  // ── session_continue_fresh ───────────────────────────────────────
  server.tool(
    "session_continue_fresh",
    "Spawn a NEW agent session that continues the work of an existing " +
      "session with a structured checkpoint as its initial prompt. By " +
      "default the new session uses the same harness, model, " +
      "route, access profile, posture, effort, and cwd: pass `harness` " +
      "(deprecated alias `adapter`), `model`, and/or `access.profileRef` to override any of " +
      "those three axes, enabling a CROSS-harness handoff (e.g. claude-code " +
      "-> opencode). An overridden axis is validated for model x profile " +
      "eligibility the same way `agent_start` validates it — an ineligible " +
      "profile or an adapter that can't reach the model fails the spawn " +
      "instead of silently landing on a wrong wallet or a 404. The original " +
      "session is linked via `continuedFrom`/`continuedTo`, its transcript " +
      "is preserved, and the new descriptor carries `handoff: { fromHarness, " +
      "toHarness, at }` recording which harness the checkpoint moved from/to.",
    {
      ...sessionRefSchema(z),
      harness: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Override the harness slug for the fresh session: the " +
            "cross-harness handoff axis (e.g. 'opencode'). Omitted -> carried " +
            "forward from the prior session, unchanged."
        ),
      adapter: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Deprecated alias of `harness` (`harness` wins when both are set); " +
            "removed in the next major of @agentproto/runtime. Using it adds a warning."
        ),
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Override the model for the fresh session (route-identity ref)."),
      access: z
        .object({
          profileRef: z
            .string()
            .min(1)
            .describe(
              "Attach this NAMED auth profile to the fresh session. Rejected " +
                "400 if it's not eligible for the resolved (adapter x route)."
            ),
        })
        .optional()
        .describe("Switch the fresh session's billing wallet to a named auth profile."),
      notes: z
        .string()
        .max(4000)
        .optional()
        .describe(
          "Operator notes to carry over verbatim in the checkpoint's `notes` " +
            "section — decisions, constraints, anything the next session must know."
        ),
      askSource: z
        .boolean()
        .optional()
        .describe(
          "Ask the live source session to summarise itself (goal, decisions, " +
            "tests, risks, next step) as a short handoff turn before the " +
            "checkpoint is built. Default true; ignored (falls back to " +
            "transcript extraction) when the session is dead, busy or doesn't " +
            "answer within ~60s. Set false to avoid sending the session a prompt."
        ),
    },
    async input => {
      if (!resolveAgentAdapter) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "session_continue_fresh requires an adapter resolver; none is configured.",
              }),
            },
          ],
          isError: true,
        }
      }
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      if (desc.kind !== "agent-cli") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `session "${desc.id}" is not an agent-cli session`,
              }),
            },
          ],
          isError: true,
        }
      }
      // Drive gate (drive-gate.ts): the fresh-continuation target may only be
      // driven by its owner (the session that spawned it, or the operator),
      // itself, an ancestor, or an `allowPromptFrom` grantee. An explicit
      // `session:control` grant may admit another caller.
      const freshCaller = effectiveCallerSessionId(callerScope, callerSessionId)
      const freshOwnerGate = checkDrive({
        registry,
        ...(opts.messagingGrants !== undefined ? { grants: opts.messagingGrants } : {}),
        callerSessionId: freshCaller,
        target: desc,
        tool: "session_continue_fresh",
      })
      if (!freshOwnerGate.ok) {
        return {
          content: [{ type: "text", text: `session_continue_fresh: ${freshOwnerGate.message}` }],
          isError: true,
        }
      }
      const spawnDeps = buildSpawnDeps(resolveAgentAdapter)
      try {
        const result = await continueAgentSessionFresh(spawnDeps, withContextPolicy(desc).source, {
          ...(input.harness !== undefined ? { harness: input.harness } : {}),
          ...(input.adapter !== undefined ? { adapter: input.adapter } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.access !== undefined ? { access: input.access } : {}),
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          ...(input.askSource !== undefined ? { askSource: input.askSource } : {}),
          sources: checkpointSources,
        })
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  continuedFrom: result.continuedFrom,
                  continuedTo: result.descriptor.id,
                  checkpointId: result.checkpoint.checkpointId,
                  checkpointPath: result.checkpoint.checkpointPath,
                  handoff: result.descriptor.handoff,
                  ...(input.adapter !== undefined
                    ? { warnings: [`session_continue_fresh: ${adapterDeprecation("adapter", "harness")}`] }
                    : {}),
                },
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
              text: JSON.stringify({
                error: `continue fresh failed: ${err instanceof Error ? err.message : String(err)}`,
              }),
            },
          ],
          isError: true,
        }
      }
    },
  )

  // ── session_command_self ─────────────────────────────────────────
  server.tool(
    "session_command_self",
    "Run a harness slash-command (/compact, /clear, /model <id>, ...) ON YOURSELF. " +
      "A session can't type into itself, and can't compact in the middle of a turn: " +
      "the command is QUEUED on your own prompt queue and runs when your current turn " +
      "ENDS, exactly as if the operator had typed it. Only commands the adapter " +
      "manifest allows for your harness (`capabilities.selfCommands`) and that your " +
      "harness currently advertises (`session_commands`) are accepted; anything else " +
      "returns a clear refusal with the allowed list. A session whose policy sets " +
      "`contextContinuity.compactRequiresOperator` still can't compact itself.",
    {
      command: z.string().min(1).describe('Command name, with or without the slash: "compact", "/clear", "model".'),
      args: z.string().max(SELF_COMMAND_MAX_ARGS).optional().describe('One-line arguments, e.g. "claude-fable-5-2" for /model.'),
    },
    async input => {
      const asError = (obj: Record<string, unknown>) => ({
        content: [{ type: "text" as const, text: JSON.stringify(obj) }],
        isError: true as const,
      })
      const caller = effectiveCallerSessionId(callerScope, callerSessionId)
      if (!caller) {
        return asError({
          error:
            "session_command_self: the calling session can't be identified (it only works from a session). " +
            "An operator drives a session with agent_prompt.",
        })
      }
      const desc = registry.get(caller)
      if (!desc || desc.kind !== "agent-cli") {
        return asError({ error: `session_command_self: "${caller}" is not a live agent-cli session.` })
      }
      const slug = desc.harness ?? desc.adapterSlug
      let allow: readonly string[] | undefined
      try {
        const resolved = slug && resolveAgentAdapter ? await resolveAgentAdapter(slug) : null
        allow = resolved?.selfCommands
      } catch {
        allow = undefined
      }
      const plan = planSelfCommand({
        command: input.command,
        ...(input.args !== undefined ? { args: input.args } : {}),
        harness: slug,
        allow,
        available: desc.availableCommands,
      })
      if (!plan.ok) return asError({ error: plan.message, code: plan.code, allowed: plan.allowed })
      try {
        await registry.enqueuePrompt(caller, plan.text, { queue: true, source: `agent:${caller}`, origin: "agent" })
      } catch (err) {
        return asError({
          error: `session_command_self: "${plan.text}" refused: ${err instanceof Error ? err.message : String(err)}`,
          code: "enqueue_refused",
        })
      }
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              queued: true,
              command: plan.text,
              harness: slug,
              runsAt: "end-of-current-turn",
              note: "It runs when this turn ends; finish your answer first. Check session_context_status afterwards.",
            }),
          },
        ],
      }
    },
  )

  // ── session_handoff ──────────────────────────────────────────────
  server.tool(
    "session_handoff",
    "Hand a session's work to ANOTHER MODEL and/or HARNESS — callable on " +
      "yourself (omit the session ref: \"I'm a Sonnet session, pass me to " +
      "Fable\"). The successor takes over the label, the parent, the children, " +
      "the follows and the declared succession (`succeeds`); the old session is " +
      "closed only after the new one is confirmed running. `context` decides " +
      "how much of the conversation travels: `handoff-summary` (default) = a " +
      "structured status plus the previous session id and how to re-read it " +
      "(`transcript_read`); `harness-compact` = the harness's native /compact, " +
      "then the model switch (in place when the harness stays); `none` = only " +
      "the model, in place, no new session (same harness; refused when the " +
      "harness can't switch live). Model policy and auth-profile " +
      "allow-lists are enforced: a refused model returns an explicit " +
      "`model_refused` and nothing is switched.",
    {
      ...sessionRefSchema(z),
      context: z
        .enum(HANDOFF_CONTEXT_MODES)
        .optional()
        .describe(
          "What travels. `handoff-summary` (default) | `harness-compact` | `none`.",
        ),
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Target model (e.g. claude-fable-5-2). Omitted = keep the current model."),
      harness: z
        .string()
        .min(1)
        .optional()
        .describe("Target harness slug (e.g. codex). Omitted = keep the current harness. Not allowed with context `none`."),
      access: z
        .object({ profileRef: z.string().min(1) })
        .optional()
        .describe("Named auth profile (billing wallet) for the successor. Eligibility is validated like agent_start."),
      notes: z
        .string()
        .max(3000)
        .optional()
        .describe(
          "Your own status for the next agent: goal, decisions, what is done, the next step. " +
            "When you hand off YOURSELF this is the summary (you can't be asked mid-turn), so write it.",
        ),
      closeSource: z
        .boolean()
        .optional()
        .describe("Close the old session once the new one runs (default true). Ignored for in-place modes."),
      askSource: z
        .boolean()
        .optional()
        .describe("handoff-summary only: ask the live source to summarise itself first (default true; always false on a self-handoff)."),
    },
    async input => {
      const asError = (obj: Record<string, unknown>) => ({
        content: [{ type: "text" as const, text: JSON.stringify(obj) }],
        isError: true as const,
      })
      if (!resolveAgentAdapter) {
        return asError({ error: "session_handoff requires an adapter resolver; none is configured." })
      }
      const caller = effectiveCallerSessionId(callerScope, callerSessionId)
      const hasRef = Boolean(
        refString(input.sessionId) ?? refString((input as { id?: unknown }).id) ?? refString(input.idOrName) ?? refString(input.slug),
      )
      const desc = hasRef
        ? resolveSessionDesc(registry, input)
        : caller !== undefined
          ? registry.get(caller)
          : undefined
      if (!desc) {
        return asError({
          error: hasRef
            ? `no session "${sessionRefQuery(input)}" found`
            : "session_handoff: no session given and the caller can't be identified — pass sessionId.",
        })
      }
      if (desc.kind !== "agent-cli") {
        return asError({ error: `session "${desc.id}" is not an agent-cli session` })
      }
      const gate = checkDrive({
        registry,
        ...(opts.messagingGrants !== undefined ? { grants: opts.messagingGrants } : {}),
        callerSessionId: caller,
        target: desc,
        tool: "session_handoff",
      })
      if (!gate.ok) return asError({ error: `session_handoff: ${gate.message}` })
      const spawnDeps = buildSpawnDeps(resolveAgentAdapter)
      try {
        const result = await performSessionHandoff(
          {
            spawn: spawnDeps,
            ...(caller !== undefined ? { callerSessionId: caller } : {}),
            sources: checkpointSources,
            ...(opts.cronScheduler
              ? { rearmCrons: (from: string, to: string) => opts.cronScheduler!.rearmSessionTarget(from, to) }
              : {}),
          },
          withContextPolicy(desc).source,
          {
            ...(input.context !== undefined ? { context: input.context } : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.harness !== undefined ? { harness: input.harness } : {}),
            ...(input.access !== undefined ? { access: input.access } : {}),
            ...(input.notes !== undefined ? { notes: input.notes } : {}),
            ...(input.closeSource !== undefined ? { closeSource: input.closeSource } : {}),
            ...(input.askSource !== undefined ? { askSource: input.askSource } : {}),
          },
        )
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] }
      } catch (err) {
        if (err instanceof HandoffError) {
          return asError({ error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) })
        }
        return asError({ error: `session_handoff failed: ${err instanceof Error ? err.message : String(err)}` })
      }
    },
  )

  // ── session_migrate ──────────────────────────────────────────────
  server.tool(
    "session_migrate",
    "Resume a SANDBOX session on a NEW box from its checkpoint. Boots a fresh " +
      "box from the session's workspace git remote, fetches the work branch " +
      "and the uncommitted-work snapshot the session pushed (commits come " +
      "back as commits, the snapshot's changes as uncommitted changes), " +
      "carries the transcript over as the new session's first prompt, then " +
      "stops the old session and its box if still alive. Same adapter, " +
      "model, access profile and sandbox provider unless overridden. Fails " +
      "with a clear `code` when the session is not a sandbox session, has no " +
      "work branch / workspace git remote, or has no checkpoint that reached " +
      "the remote; the old session is untouched on any failure.",
    {
      ...sessionRefSchema(z),
      sandbox: z
        .string()
        .min(1)
        .optional()
        .describe("Sandbox provider slug for the NEW box (from `list_sandbox_providers`). Default: the old session's."),
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Override the model for the new session. Default: the old session's."),
      profile: z
        .string()
        .min(1)
        .optional()
        .describe("Auth profile (billing wallet) for the new session. Default: the old session's."),
    },
    async input => {
      const fail = (error: string, code?: string) => ({
        content: [{ type: "text" as const, text: JSON.stringify({ error, ...(code ? { code } : {}) }) }],
        isError: true,
      })
      if (!resolveAgentAdapter) return fail("session_migrate requires an adapter resolver; none is configured.")
      const desc = resolveSessionDesc(registry, input)
      if (!desc) return fail(`no session "${sessionRefQuery(input)}" found`, "no_such_session")
      const spawnDeps = buildSpawnDeps(resolveAgentAdapter)
      try {
        const result = await migrateSandboxSession(spawnDeps, desc, {
          ...(input.sandbox !== undefined ? { sandbox: input.sandbox } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.profile !== undefined ? { access: { profileRef: input.profile } } : {}),
          sources: checkpointSources,
        })
        return {
          content: [{ type: "text" as const, text: JSON.stringify(summarizeMigration(result), null, 2) }],
        }
      } catch (err) {
        if (err instanceof SessionMigrateError) return fail(err.message, err.code)
        if (err instanceof ContinueFreshSpawnError) return fail(err.message, err.code)
        return fail(`migrate failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  )

  // ── session_compact ──────────────────────────────────────────────
  server.tool(
    "session_compact",
    "Best-effort request to the harness to compact the session's context. " +
      "This sends a '/compact' prompt to the live session; adapters that do " +
      "not support compaction will report an error or ignore it. Use this " +
      "opportunistically before continuing fresh.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      if (desc.kind !== "agent-cli") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `session "${desc.id}" is not an agent-cli session`,
              }),
            },
          ],
          isError: true,
        }
      }
      const isAlive = desc.status === "running" || desc.status === "starting"
      if (!isAlive) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `session "${desc.id}" is not live`,
              }),
            },
          ],
          isError: true,
        }
      }
      try {
        // Attribute the prompt to the calling session (same rule as
        // `agent_prompt`) so a session whose policy reserves compaction to
        // the operator (`compactRequiresOperator`) can tell this isn't one.
        const promptSource = callerScope?.ownerSessionId ?? callerSessionId
        await registry.sendPrompt(
          desc.id,
          "/compact",
          promptSource ? { source: `agent:${promptSource}` } : undefined,
        )
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                sessionId: desc.id,
                compactRequested: true,
                note: "Compaction is adapter-dependent; verify with session_context_status.",
              }),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `compact failed: ${err instanceof Error ? err.message : String(err)}`,
              }),
            },
          ],
          isError: true,
        }
      }
    },
  )

  // ── usage_rollup ─────────────────────────────────────────────────
  server.tool(
    "usage_rollup",
    "Local-derived, provider-agnostic spend ESTIMATE over a rolling window — " +
      "\"how much did profile X / model Y / harness Z spend in the last 5h / " +
      "7d?\". Aggregated from the durable per-session `usage_snapshot` records " +
      "the daemon writes at every turn-end/exit, NOT the provider's actual " +
      "bill: `basis` is always `\"local-estimate\"`. Cost comes straight from " +
      "the pre-priced snapshots (adapter-reported or catalog-computed) and is " +
      "never re-priced here; tokens for models with no catalog price are " +
      "surfaced separately in `unpricedTokens` (never fabricated as $0). " +
      "The window's prompt-cache split is carried alongside: " +
      "`cacheReadTokens` / `cacheWriteTokens` / `reasoningTokens` on the " +
      "buckets, omitted entirely when no session in the window reports them " +
      "(never zero-filled). " +
      "Broken down by profile, model, and harness. On the scoped orchestrator " +
      "gateway it is subtree-scoped — a child orchestrator only sees sessions " +
      "it (transitively) spawned.",
    {
      window: z
        .string()
        .min(1)
        .describe(
          "Rolling window: shorthand `<int><s|m|h|d|w>` (e.g. \"5h\", \"7d\", " +
            "\"30m\", \"2w\") or an ISO-8601 duration (e.g. \"P7D\", \"PT5H\", " +
            "\"P1DT12H\"). The window is `[now − duration, now]`.",
        ),
      groupBy: z
        .array(z.enum(["profile", "model", "harness"]))
        .optional()
        .describe(
          "Which breakdowns to return. Omit for all three (profile + model + " +
            "harness). `total` and the window metadata are always returned.",
        ),
      profileRef: z
        .string()
        .optional()
        .describe("Filter to a single auth profile by its `profileRef`."),
      probe: z
        .boolean()
        .optional()
        .describe(
          "Opt in to a LIVE provider refresh of `byProfile[].remaining`. " +
            "Default false — this read is side-effect-free and reports only " +
            "the last-seen provider value (or omits `remaining` when none is " +
            "known; never fabricated). When true, a best-effort minimal " +
            "metadata call is made per Anthropic OAuth profile to refresh the " +
            "value; that call consumes a sliver of that profile's OWN " +
            "rate-limit budget and never blocks or fails the rollup.",
        ),
      githubEgress: z
        .boolean()
        .optional()
        .describe(
          "Also return `githubEgress`: the daemon's own GitHub CLI calls over " +
            "the same window — `total`, `byBucket`, `top` callers per bucket, and " +
            "per bucket the share the daemon did NOT make (`unattributed`: other " +
            "holders of the token, from the 5-minute `gh api rate_limit` " +
            "reconciliation). Counts are kept 24 h: a longer window is clamped. Counts only; no argument values.",
        ),
    },
    async input => {
      const parsed = parseWindow(input.window)
      if ("error" in parsed) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "invalid_window", message: parsed.error }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): a scoped orchestrator only rolls up sessions in
      // its own subtree. Full list (includeArchived) so an archived ancestor
      // doesn't sever the parent→child graph collectSubtree's BFS walks.
      let onlyIds: Set<string> | undefined
      if (callerScope) {
        onlyIds = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
      }
      const sessions = await collectSessionSnapshots(registry, {
        ...(onlyIds ? { onlyIds } : {}),
        ...(input.profileRef ? { profileRef: input.profileRef } : {}),
      })
      const baseRollup = rollupUsage(sessions, { window: input.window, nowMs: Date.now() })
      // Best-effort per-provider "remaining quota" enrichment — never fatal:
      // any failure returns the un-enriched rollup unchanged.
      const rollup = await enrichRollupWithProviderQuota(baseRollup, input.window, {
        probe: input.probe ?? false,
      })
      // Best-effort per-provider "account credits" (prepaid balance) enrichment
      // — also never fatal: any failure returns the rollup unchanged. Rides on
      // the same byProfile entries, so it survives the groupBy pruning below.
      const rollupWithCredits = await enrichRollupWithAccountCredits(rollup)
      // Prune the breakdowns not requested; always keep total + window metadata.
      let result: unknown = rollupWithCredits
      if (input.groupBy) {
        const want = new Set(input.groupBy)
        const {
          byProfile: _byProfile,
          byModel: _byModel,
          byHarness: _byHarness,
          ...rest
        } = rollupWithCredits
        result = {
          ...rest,
          ...(want.has("profile") ? { byProfile: rollupWithCredits.byProfile } : {}),
          ...(want.has("model") ? { byModel: rollupWithCredits.byModel } : {}),
          ...(want.has("harness") ? { byHarness: rollupWithCredits.byHarness } : {}),
        }
      }
      if (input.githubEgress) {
        result = {
          ...(result as object),
          githubEgress: {
            ...sharedEgressMeter().report("github", parsed.ms),
            // Calls made by sessions' own `gh` (counting shim journal), per session.
            sessionJournal: await readGhJournal(parsed.ms),
          },
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
      }
    },
  )

  // ── terminal_sessions_list ──────────────────────────────────────
  // Migrated onto the AIP contract layer (session_list's pattern): the
  // pagination/compact/fields concerns + error normalization are the
  // catchErrors()/paginated() transformers' job; the handler keeps only
  // the filters (subtree scoping left hand-rolled, see session_list).
  const terminalSessionsListSchema = z.object({
    kind: z
      .enum(["terminal", "agent-cli", "command", "all"])
      .optional()
      .describe(
        "Optional override of the default `terminal` filter. `all` returns every kind."
      ),
    onlyAlive: z
      .boolean()
      .optional()
      .describe("When true, only running/starting sessions. Default false."),
    status: z
      .enum(["starting", "running", "exited", "killed", "error"])
      .optional()
      .describe("Filter by exact status (overrides onlyAlive)."),
  })
  registerPaginatedListTool<
    z.infer<typeof terminalSessionsListSchema>,
    Omit<SessionDescriptor, "ptyResumeEnv">
  >({
    id: "terminal_sessions_list",
    description:
      "List terminal/PTY sessions tracked by the daemon. Equivalent to `session_list({kind: 'terminal'})`. " +
      "Each entry includes `kind`, `pty`, `status`, age, etc. Use this when you only want " +
      "the terminal subset. COMPACT BY DEFAULT: each entry is session_list's slim " +
      "projection; pass `full: true` (or `compact: false`) for the complete, " +
      "unprojected per-session record. Without `limit`/`cursor` at most 50 rows " +
      "come back; when there are more the reply carries `total`, " +
      "`partial: true` and a `nextCursor`; pass it as `cursor` (with a " +
      "`limit`) for the rest, or filter with `onlyAlive` / `status`.",
    schema: terminalSessionsListSchema,
    body: async input => {
      // Full list (includeArchived) for subtree correctness — see
      // session_list's docblock; archived rows are hidden below,
      // unconditionally (this tool has no includeArchived opt-in).
      let rows = registry.list({ includeArchived: true })
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      rows = rows.filter(s => !s.archived)
      const kind = input.kind ?? "terminal"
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
      return rows.map(publicSessionDescriptor)
    },
    project: compactSessionItemWithProvenance,
    keyOf: s => s.id,
    itemKey: "sessions",
    // Dead terminals pile up: an unpaged call used to return every row
    // (65k+ chars, over the MCP output cap). Cap it and say so.
    defaultLimit: 50,
  })

  // ── command_list ────────────────────────────────────────────────
  // Migrated onto the AIP contract layer (session_list's pattern) — see
  // terminal_sessions_list above.
  const commandListSchema = z.object({
    kind: z
      .enum(["terminal", "agent-cli", "command", "all"])
      .optional()
      .describe(
        "Optional override of the default `command` filter. `all` returns every kind."
      ),
    onlyAlive: z
      .boolean()
      .optional()
      .describe("When true, only running/starting sessions. Default false."),
    status: z
      .enum(["starting", "running", "exited", "killed", "error"])
      .optional()
      .describe("Filter by exact status (overrides onlyAlive)."),
  })
  registerPaginatedListTool<
    z.infer<typeof commandListSchema>,
    Omit<SessionDescriptor, "ptyResumeEnv">
  >({
    id: "command_list",
    description:
      "List command sessions tracked by the daemon. Equivalent to `session_list({kind: 'command'})`. " +
      "Each entry includes `kind`, `status`, age, exit code, etc. Use this when you only want " +
      "the command subset. COMPACT BY DEFAULT: each entry is session_list's slim " +
      "projection (stdout/stderr and the rest of the bulky echo stay behind " +
      "`full: true`).",
    schema: commandListSchema,
    body: async input => {
      // Full list (includeArchived) for subtree correctness — see
      // session_list's docblock; archived rows are hidden below,
      // unconditionally (this tool has no includeArchived opt-in).
      let rows = registry.list({ includeArchived: true })
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      rows = rows.filter(s => !s.archived)
      const kind = input.kind ?? "command"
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
      return rows.map(publicSessionDescriptor)
    },
    project: compactSessionItemWithProvenance,
    keyOf: s => s.id,
    itemKey: "sessions",
  })

  // ── mcp_discovered_list ─────────────────────────────────────────
  // Migrated onto the AIP contract layer (session_list's pattern). The
  // discovered entries are COMPACT by default — env/headers (potentially
  // secret-bearing) and spawn details stay behind `full: true`.
  const mcpDiscoveredListSchema = z.object({})
  registerPaginatedListTool<Record<string, never>, DiscoveredMcp>({
    id: "mcp_discovered_list",
    description:
      "Discover MCP servers already configured in the user's other agent " +
      "tooling (claude-code, cursor, goose). Returns the union with source " +
      "attribution so the operator can suggest 'I see you have a chrome-devtools " +
      "MCP set up in claude — want me to use it?' instead of asking the user " +
      "to re-configure. Read-only — does not modify any host's config. " +
      "COMPACT BY DEFAULT: each entry carries id/source/scope/name/type; " +
      "pass `full: true` for the complete entry (command/args/env/headers/url).",
    schema: mcpDiscoveredListSchema,
    body: async () => {
      const mcps = await discoverMcps()
      return mcps
    },
    project: compactDiscoveredMcp,
    keyOf: m => m.id,
    itemKey: "mcps",
  })

  // ── mcp_imported_list ───────────────────────────────────────────
  // Migrated onto the AIP contract layer (session_list's pattern). Each
  // entry is the compact id/alias/addedAt + snapshot-identity projection;
  // the full snapshot (command/args/env/headers) stays behind `full: true`.
  const mcpImportedListSchema = z.object({})
  registerPaginatedListTool<Record<string, never>, ImportedMcpEntry>({
    id: "mcp_imported_list",
    description:
      "Return the user's curated set of MCP servers — the ones they've " +
      "imported from claude / cursor / workspace configs into the daemon. " +
      "Use to know which MCPs the operator may freely call vs. ones still " +
      "showing up in `mcp_discovered_list` waiting on the user's blessing. " +
      "COMPACT BY DEFAULT: each entry carries id/alias/addedAt plus the " +
      "snapshot's source/name/type; pass `full: true` for the complete " +
      "entry including the full snapshot.",
    schema: mcpImportedListSchema,
    body: async () => {
      const config = await loadImportedMcps()
      return config.imports
    },
    project: compactImportedMcpEntry,
    keyOf: e => e.id,
    itemKey: "imports",
  })

  // ── capabilities_inventory ───────────────────────────────────────
  // Read-only, never throws — a failure in one source (MCP discovery, the
  // proxy registry, an adapter package that fails to import) becomes an
  // `error` string on that block alone; the rest of the inventory still
  // returns. See `capabilities-inventory.ts` for the shared builder (also
  // backs the `GET /capabilities/inventory` HTTP twin in http-server.ts).
  server.tool(
    "capabilities_inventory",
    "One read that answers: which MCP servers does the daemon know " +
      "(imported, discovered but not imported), are they up, what tools do " +
      "they have, which harnesses can reach them by default, who's using " +
      "them right now; and which skills are installed, for which harness. " +
      "Read-only and side-effect-free — never connects to an MCP just to " +
      "count its tools, never fetches a skill pack from the network. " +
      "Powers the `@agentproto/config` app's Capabilities section.",
    {},
    async () => {
      const inventory = await computeCapabilitiesInventory({
        registry,
        listAgentAdapters,
        mcpProxy,
      })
      return {
        content: [{ type: "text", text: JSON.stringify(inventory) }],
      }
    }
  )

  // ── mcp_import ─────────────────────────────────────────────────
  server.tool(
    "mcp_import",
    "Import a discovered MCP into the daemon's curated set. The agent " +
      "calls `mcp_discovered_list` first, asks the user, then commits the " +
      "choice via this tool. The snapshot is captured at import time so " +
      "the entry stays usable if the source config (claude/cursor) is " +
      "later removed.",
    {
      sourceMcpId: z
        .string()
        .min(1)
        .describe(
          "The discovered MCP id from `mcp_discovered_list` " +
            "(e.g. 'claude-code:project:/path:chrome-devtools')."
        ),
      alias: z
        .string()
        .optional()
        .describe(
          "Optional friendly name to display. Defaults to the source MCP's name."
        ),
      allowTools: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Optional source-side tool allow-list (exact names or `*` patterns, " +
            "e.g. `list_*`). Enforced by the daemon on every path to this " +
            "import (`/mcp/imported/<id>`, `mcp_imported_tool_list`, " +
            "`mcp_imported_call`): other tools are hidden and refused. A " +
            "re-import without this field keeps the existing list."
        ),
      callTimeoutMs: callTimeoutMsSchema,
    },
    async input => {
      try {
        const discovered = await discoverMcps()
        const snapshot = discovered.find(d => d.id === input.sourceMcpId)
        if (!snapshot) {
          return {
            content: [
              {
                type: "text",
                text: `mcp_import: discovered MCP "${input.sourceMcpId}" not found. Re-run mcp_discovered_list to get current ids.`,
              },
            ],
            isError: true,
          }
        }
        const added = await withImportsLock(async () => {
          const cfg = await loadImportedMcps()
          const out = await addImportWithSecrets(
            cfg,
            {
              snapshot,
              ...(input.alias ? { alias: input.alias } : {}),
              ...(input.allowTools ? { allowTools: input.allowTools } : {}),
              ...(input.callTimeoutMs !== undefined ? { callTimeoutMs: input.callTimeoutMs } : {}),
            },
            getMcpCredentialDeps()
          )
          await saveImportedMcps(out.config)
          return out
        })
        // Re-importing an existing id may leave an unchanged snapshot, so
        // `ensureCurrent`'s snapshot comparison keeps the old pooled client
        // and its stale tool cache. Drop it explicitly so the next read
        // reconnects and re-lists.
        if (mcpProxy) await mcpProxy.invalidate(added.entry.id)
        const out =
          added.warnings.length > 0
            ? { ...added.entry, warnings: added.warnings }
            : added.entry
        return {
          content: [{ type: "text", text: JSON.stringify(out) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `mcp_import failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── mcp_imported_remove ────────────────────────────────────────
  server.tool(
    "mcp_imported_remove",
    "Remove a previously-imported MCP from the daemon's curated set. " +
      "Use when the user no longer wants the operator referencing it.",
    {
      confirmInUse: z.boolean().optional().describe("Confirm removal when active sessions still mount this import."),
      id: z
        .string()
        .min(1)
        .describe(
          "The imported MCP id (matches the discovered MCP id at import time)."
        ),
    },
    async input => {
      try {
        const cfg = await loadImportedMcps()
        if (!cfg.imports.some(e => e.id === input.id)) {
          return {
            content: [
              {
                type: "text",
                text: `mcp_imported_remove: id "${input.id}" not in imports. Use mcp_imported_list to see current entries.`,
              },
            ],
            isError: true,
          }
        }
        const sessionIds = sessionsUsingMcpImport(input.id, registry.list())
        if (sessionIds.length && input.confirmInUse !== true) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "import_in_use", sessionIds }) }],
            isError: true,
          }
        }
        await saveImportedMcps(removeImport(cfg, input.id))
        return {
          content: [
            { type: "text", text: JSON.stringify({ ok: true, id: input.id }) },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `mcp_imported_remove failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── skill_imported_list ─────────────────────────────────────────
  // Mirror of `mcp_imported_list` for skills. Entries are compact by
  // default (id/alias/addedAt/sha); `sourcePath` stays behind `full: true`.
  const skillImportedListSchema = z.object({})
  registerPaginatedListTool<Record<string, never>, ImportedSkillEntry>({
    id: "skill_imported_list",
    description:
      "Return the user's curated set of imported skills — the SKILL.md " +
      "folders they've copied into the daemon for delivery to spawned " +
      "sessions. Read-only; does not touch the source folders. " +
      "COMPACT BY DEFAULT: each entry carries id/alias/addedAt/sha; pass " +
      "`full: true` for the complete entry including sourcePath.",
    schema: skillImportedListSchema,
    body: async () => {
      const config = await loadImportedSkills()
      return config.imports
    },
    project: compactImportedSkillEntry,
    keyOf: e => e.id,
    itemKey: "imports",
  })

  // ── skill_import ────────────────────────────────────────────────
  server.tool(
    "skill_import",
    "Import a skill folder into the daemon's curated set so it can be " +
      "delivered to spawned sessions. Copies the folder holding `SKILL.md` " +
      "into ~/.agentproto/skills/<id>/ and records it. The copy is a " +
      "snapshot — the entry stays usable if the source later moves or is " +
      "removed; re-run `skill_resync` to pick up edits.",
    {
      path: z
        .string()
        .min(1)
        .describe(
          "Absolute path to the skill folder — the one containing SKILL.md."
        ),
      alias: z
        .string()
        .min(1)
        .max(64)
        .regex(
          NAME_PATTERN,
          "alias must be a bare slug: lowercase letters/digits with single " +
            "hyphens, no leading/trailing hyphen (it names the delivery dir)."
        )
        .optional()
        .describe(
          "Optional display/dir name. Defaults to the skill's frontmatter `name`."
        ),
      access: z
        .enum(["read", "write", "approve"])
        .nullable()
        .optional()
        .describe(
          "Who sees the skill on the /mcp gateway: `read` every caller, " +
            "`write`/`approve` only an agent that lists `skill.<id>` in the " +
            "allow list of its agentproto tools item. Omitted: `read` " +
            "(re-import keeps the prior class); null clears it."
        ),
    },
    async input => {
      try {
        const { entry } = await importSkill({
          sourcePath: input.path,
          ...(input.alias ? { alias: input.alias } : {}),
          ...(input.access !== undefined ? { access: input.access } : {}),
        })
        return {
          content: [{ type: "text", text: JSON.stringify(entry) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `skill_import failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── skill_imported_remove ────────────────────────────────────────
  server.tool(
    "skill_imported_remove",
    "Remove a previously-imported skill from the daemon's curated set and " +
      "delete its copied folder. Use when the operator no longer wants it " +
      "delivered to spawned sessions.",
    {
      id: z
        .string()
        .min(1)
        .describe("The imported skill id — the SKILL.md frontmatter `name`."),
    },
    async input => {
      try {
        const { removed } = await removeImportedSkill(input.id)
        if (!removed) {
          return {
            content: [
              {
                type: "text",
                text: `skill_imported_remove: id "${input.id}" not in imports. Use skill_imported_list to see current entries.`,
              },
            ],
            isError: true,
          }
        }
        return {
          content: [
            { type: "text", text: JSON.stringify({ ok: true, id: input.id }) },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `skill_imported_remove failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── skill_resync ────────────────────────────────────────────────
  server.tool(
    "skill_resync",
    "Re-copy an imported skill from its original source folder when the " +
      "source's contents changed — the daemon keeps a content hash, so an " +
      "unchanged resync is a no-op. A missing source is reported as a " +
      "warning and leaves the existing entry intact.",
    {
      id: z
        .string()
        .min(1)
        .describe("The imported skill id to re-copy from its source folder."),
    },
    async input => {
      try {
        const result = await resyncImportedSkill(input.id)
        if (!result.entry) {
          return {
            content: [
              {
                type: "text",
                text: `skill_resync: ${
                  result.warnings[0] ?? `id "${input.id}" not found`
                }. Use skill_imported_list to see current entries.`,
              },
            ],
            isError: true,
          }
        }
        const out =
          result.warnings.length > 0
            ? { ...result.entry, changed: result.changed, warnings: result.warnings }
            : { ...result.entry, changed: result.changed }
        return {
          content: [{ type: "text", text: JSON.stringify(out) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `skill_resync failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── mcp_imported_status ────────────────────────────────────────
  // The 3 proxy tools share the same wiring guard — register them
  // only when the host injected a proxy registry, otherwise emit a
  // clear "not enabled" error so the agent doesn't think the daemon
  // silently dropped the call.
  server.tool(
    "mcp_imported_status",
    "Snapshot every imported MCP server with its connection status, " +
      "transport type, and tool count. Use this first when an operator " +
      "wonders 'what MCPs do I actually have access to right now?' — the " +
      "answer covers both 'imported but not yet connected' and 'connected " +
      "with N tools'. Errors during connect surface in `lastError`.",
    {},
    async () => {
      if (!mcpProxy) {
        return {
          content: [
            {
              type: "text",
              text:
                "mcp_imported_status is not enabled — daemon was started without " +
                "an MCP proxy. The host must wire `mcpProxy` in createGateway.",
            },
          ],
          isError: true,
        }
      }
      try {
        const aliases = await mcpProxy.listAliases()
        return {
          content: [
            { type: "text", text: JSON.stringify({ imports: aliases }) },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `mcp_imported_status failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── mcp_imported_tool_list ────────────────────────────────────
  // Migrated onto the AIP contract layer (session_list's pattern). The
  // bespoke `compact`/`schema` params are replaced by the transformer's
  // shared pagination params: rows are COMPACT (name + description) by
  // default, `full: true` returns the complete upstream descriptor
  // (including `inputSchema`), and `fields` allowlists per-item keys.
  const mcpImportedToolListSchema = z.object({
    alias: z
      .string()
      .min(1)
      .describe(
        "Alias from `mcp_imported_list` / `mcp_imported_status` " +
          "(typically the original MCP name, e.g. 'chrome-devtools')."
      ),
  })
  registerPaginatedListTool<z.infer<typeof mcpImportedToolListSchema>, ProxyToolDescriptor>({
    id: "mcp_imported_tool_list",
    description:
      "List the tools exposed by one imported MCP server. The proxy " +
      "lazily connects on first call — first-use latency includes the " +
      "transport handshake (stdio: ~1-2s for npx-spawned servers; " +
      "http/sse: <100ms). COMPACT BY DEFAULT: each entry carries name + " +
      "description; pass `full: true` for the upstream descriptor verbatim " +
      "including its `inputSchema` (JSON Schema), which you can use to " +
      "build a valid `arguments` object for the follow-up " +
      "`mcp_imported_call` invocation.",
    schema: mcpImportedToolListSchema,
    body: async input => {
      if (!mcpProxy) {
        throw new Error(
          "mcp_imported_tool_list is not enabled — see mcp_imported_status.",
        )
      }
      const out = await mcpProxy.listTools(input.alias)
      if (!out.ok) {
        throw new Error(
          `mcp_imported_tool_list "${input.alias}": ${out.error}`,
        )
      }
      return out.tools
    },
    project: compactProxyTool,
    keyOf: t => t.name,
    itemKey: "tools",
  })

  // ── mcp_imported_call ──────────────────────────────────────────
  server.tool(
    "mcp_imported_call",
    "Invoke a tool on an imported MCP server. The daemon proxies the " +
      "call through the live client connection — the upstream server " +
      "validates `arguments` against its own input schema (which you " +
      "can fetch via `mcp_imported_tool_list`). The full upstream " +
      "result is returned verbatim, including `isError` flags so the " +
      "operator sees the original failure shape.",
    {
      alias: z.string().min(1).describe("Imported MCP alias."),
      toolName: z
        .string()
        .min(1)
        .describe(
          "Tool name as it appears in `mcp_imported_tool_list` " +
            "(NOT a namespaced version — pass the upstream's own name)."
        ),
      args: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "Tool arguments as a JSON object. Schema is the upstream's " +
            "— the proxy doesn't validate, only forwards. Default: empty object."
        ),
    },
    async input => {
      if (!mcpProxy) {
        return {
          content: [
            {
              type: "text",
              text: "mcp_imported_call is not enabled — see mcp_imported_status.",
            },
          ],
          isError: true,
        }
      }
      const caller = callerScope?.ownerSessionId ?? callerSessionId
      const out = await mcpProxy.callTool(
        input.alias,
        input.toolName,
        input.args ?? {},
        caller ? { callerSessionId: caller } : undefined
      )
      if (!out.ok) {
        return {
          content: [
            {
              type: "text",
              text: `mcp_imported_call "${input.alias}".${input.toolName}: ${out.error}`,
            },
          ],
          isError: true,
        }
      }
      // Forward the upstream result. The MCP SDK's CallToolResult is
      // already in the {content, isError?} shape we return — pass it
      // through with a note that it came from the proxy.
      return out.result as {
        content: Array<{ type: "text"; text: string }>
        isError?: boolean
      }
    }
  )

  // ── bundle_list (PLAN D phase 1) ──────────────────────────────
  // A capability bundle carries no secrets (unlike an imported-MCP
  // snapshot's command/args/env/headers), so there is no compact/full
  // split here — `project` is the identity function and every field is
  // always returned. `dangling` is computed fresh against the live
  // imported-MCP set on every call, not persisted on the bundle itself.
  const bundleListSchema = z.object({})
  registerPaginatedListTool<Record<string, never>, Bundle & { dangling: string[] }>({
    id: "bundle_list",
    description:
      "List capability bundles — named sets of imported MCPs + skills (+ " +
      "optionally the daemon's own /mcp) attachable to ANY harness in one " +
      "`agent_start({bundles:[...]})` call. Imported MCPs reach the harness " +
      "as their own MCP server with native tool names (via the daemon's " +
      "/mcp/imported/<id> passthrough) — never the two-step " +
      "mcp_imported_tool_list/mcp_imported_call indirection. `dangling` " +
      "flags mcpImports ids whose underlying import was removed " +
      "(mcp_imported_remove) since the bundle was saved; a spawn naming " +
      "this bundle skips those entries with a warning.",
    schema: bundleListSchema,
    body: async () => {
      const [bundlesFile, importedConfig, config] = await Promise.all([
        loadBundles(),
        loadImportedMcps(),
        loadConfig(),
      ])
      const importedIds = new Set(importedConfig.imports.map(e => e.id))
      return effectiveBundles(
        bundlesFile.bundles,
        config.defaults?.browser?.proxyImport,
        importedConfig,
      ).map(b => ({ ...b, dangling: danglingImports(b, importedIds) }))
    },
    project: item => item,
    keyOf: b => b.id,
    itemKey: "bundles",
  })

  // ── bundle_create ──────────────────────────────────────────────
  server.tool(
    "bundle_create",
    "Create a capability bundle. Fails if `id` already exists (use " +
      "bundle_update) or if `mcpImports` names an id not in `mcp_imported_list`.",
    {
      id: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]*$/, "id must be lowercase kebab-case (letters, digits, hyphens)")
        .describe("Stable machine-local id, e.g. 'research'."),
      label: z.string().min(1).describe("Human-readable name."),
      description: z.string().min(1).optional(),
      mcpImports: z
        .union([z.array(z.string().min(1)), z.literal("*")])
        .optional()
        .describe(
          "Imported-MCP ids from `mcp_imported_list`, or \"*\" for every import present at spawn time (opt-in; floods the tool palette). Default [].",
        ),
      toolFilters: z
        .record(
          z.string().min(1),
          z.object({
            allow: z.array(z.string().min(1)).min(1, "allow must be non-empty (omit it to allow every tool)").optional(),
            deny: z.array(z.string().min(1)).optional(),
          }),
        )
        .optional()
        .describe(
          "Per-import tool filters keyed by import id (must be in mcpImports): {allow?: string[], deny?: string[]}. Entries are exact tool names or `*` patterns (e.g. `list_*`); deny wins; a non-empty allow limits the import to those tools.",
        ),
      includeDaemon: z
        .boolean()
        .optional()
        .describe("Also mount the daemon's own scoped /mcp for a spawn carrying this bundle."),
      skills: z
        .array(z.string().min(1))
        .optional()
        .describe("Skill ids unioned into a spawn's resolved skill list. Default []."),
    },
    async input => {
      try {
        const bundle = await createBundle({
          id: input.id,
          label: input.label,
          ...(input.description ? { description: input.description } : {}),
          mcpImports: input.mcpImports ?? [],
          ...(input.toolFilters ? { toolFilters: input.toolFilters } : {}),
          ...(input.includeDaemon !== undefined ? { includeDaemon: input.includeDaemon } : {}),
          skills: input.skills ?? [],
        })
        return { content: [{ type: "text", text: JSON.stringify(bundle) }] }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `bundle_create failed: ${err instanceof BundleValidationError ? err.message : err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // ── bundle_update ──────────────────────────────────────────────
  server.tool(
    "bundle_update",
    "Update an existing capability bundle. Fields present in the call " +
      "REPLACE the bundle's own (arrays are replaced wholesale, not merged " +
      "element-wise); omitted fields are left as-is. Fails if `id` doesn't " +
      "exist (use bundle_create) or if the merged `mcpImports` names an id " +
      "not in `mcp_imported_list`.",
    {
      id: z.string().min(1).describe("Existing bundle id."),
      label: z.string().min(1).optional(),
      description: z.string().min(1).optional(),
      mcpImports: z.union([z.array(z.string().min(1)), z.literal("*")]).optional(),
      toolFilters: z
        .record(
          z.string().min(1),
          z.object({
            allow: z.array(z.string().min(1)).min(1, "allow must be non-empty (omit it to allow every tool)").optional(),
            deny: z.array(z.string().min(1)).optional(),
          }),
        )
        .optional().describe(
        "Replaces the bundle's toolFilters wholesale (pass {} to clear). Same shape as bundle_create.",
      ),
      includeDaemon: z.boolean().optional(),
      skills: z.array(z.string().min(1)).optional(),
    },
    async input => {
      try {
        const { id, ...patch } = input
        const bundle = await updateBundle(id, patch)
        return { content: [{ type: "text", text: JSON.stringify(bundle) }] }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `bundle_update failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  // ── bundle_delete ──────────────────────────────────────────────
  server.tool(
    "bundle_delete",
    "Delete a capability bundle. A future `agent_start.bundles` call naming " +
      "this id gets a spawn warning (skipped, not rejected) instead of an error.",
    { id: z.string().min(1) },
    async input => {
      const deleted = await deleteBundle(input.id)
      return { content: [{ type: "text", text: JSON.stringify({ deleted, id: input.id }) }] }
    },
  )

  // ── session_tree (WP5) ────────────────────────────────────────
  server.tool(
    "session_tree",
    "Return the orchestrator session hierarchy as a nested tree (nodes: id, label, status, " +
      "depth, harness, parentSessionId, continuedFrom, isOrchestrator). Review/workflow roots " +
      "collapse under one synthetic `reviews:<key>` group. Pass `nodeId` + `direction` for one " +
      "slice (`children`/`parent`/`siblings`/`ancestors`/`descendants`). " +
      "Details: tool_help {name:\"session_tree\"}.",
    {
      onlyAlive: z
        .boolean()
        .optional()
        .describe(
          "Only running/starting sessions (and their subtree). Default false.",
        ),
      groupByOrigin: z
        .boolean()
        .optional()
        .describe(
          "Default true: also return `byOrigin`. Ignored in navigation mode.",
        ),
      nodeId: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Scope navigation to this session id; pair with `direction`.",
        ),
      direction: z
        .enum(["children", "parent", "siblings", "ancestors", "descendants"])
        .optional()
        .describe(
          "Which slice of `nodeId` to return; pair with `nodeId`.",
        ),
      depth: z
        .number().int().min(1)
        .optional()
        .describe(
          "Level cap for `children`/`ancestors`/`descendants`; omit for unlimited.",
        ),
    },
    async input => {
      // Full list (includeArchived) for subtree correctness — see
      // session_list's docblock; archived rows are hidden below,
      // unconditionally (this tool has no includeArchived opt-in).
      let rows = registry.list({ includeArchived: true })
      // Subtree scoping (WP5 / WP4): same gate as session_list.
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, rows)
        rows = rows.filter(s => subtree.has(s.id))
      }
      rows = rows.filter(s => !s.archived)
      if (input.onlyAlive) {
        rows = rows.filter(
          s => s.status === "running" || s.status === "starting",
        )
      }
      // One index-backed ledger lookup (+ the in-process runner list) for
      // every visible node, never a per-node query — see resolveReviewBadges.
      const reviewBadgesById = reviewRunner
        ? await resolveReviewBadges(reviewRunner, rows.map(s => s.id))
        : undefined
      const badgesFor = reviewBadgesById ? (id: string) => reviewBadgesById.get(id) : undefined
      // ── Navigation mode (nodeId + direction) ──────────────────────
      // Additive slice of the tree: when both params arrive, walk the flat
      // (already scope/onlyAlive/archived-filtered) list instead of building
      // the whole dump. Exactly one of the two params is a validation error,
      // not a silent fallback to the full dump (PR #1194 bug class).
      if (input.nodeId !== undefined || input.direction !== undefined) {
        if (input.nodeId === undefined || input.direction === undefined) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error:
                    "session_tree: `nodeId` and `direction` must be passed " +
                    "together — got " +
                    (input.nodeId === undefined ? "only `direction`" : "only `nodeId`") +
                    ". Omit both for the full tree dump.",
                }),
              },
            ],
            isError: true,
          }
        }
        const nodeDesc = rows.find(s => s.id === input.nodeId)
        if (!nodeDesc) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error:
                    `session_tree: node "${input.nodeId}" not found in the ` +
                    "(scope-filtered) session list — it may be archived, dead " +
                    "under onlyAlive, or outside the caller's subtree.",
                }),
              },
            ],
            isError: true,
          }
        }
        // Same parent→children index buildSessionTree uses, so `isOrchestrator`
        // and depth ordering stay consistent with the full-dump view.
        const idSet = new Set(rows.map(s => s.id))
        const childrenOf = new Map<string, SessionDescriptor[]>()
        for (const s of rows) {
          if (s.parentSessionId && idSet.has(s.parentSessionId)) {
            const arr = childrenOf.get(s.parentSessionId)
            if (arr) arr.push(s)
            else childrenOf.set(s.parentSessionId, [s])
          }
        }
        const orchestratorIds = new Set(childrenOf.keys())
        const toNode = (s: SessionDescriptor): SessionTreeNode => ({
          id: s.id,
          ...(s.label ? { label: s.label } : {}),
          status: s.status,
          currentPhase: s.currentPhase,
          secondsSinceLastActivity: s.secondsSinceLastActivity,
          toolCallsThisTurn: s.toolCallsThisTurn,
          depth: s.depth ?? 0,
          ...(s.adapterSlug ? { adapterSlug: s.adapterSlug } : {}),
          ...((s.harness ?? s.adapterSlug) ? { harness: s.harness ?? s.adapterSlug } : {}),
          ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
          ...(s.origin ? { origin: s.origin } : {}),
          ...(s.continuedFrom ? { continuedFrom: s.continuedFrom } : {}),
          ...(s.continuationGeneration !== undefined
            ? { continuationGeneration: s.continuationGeneration }
            : {}),
          ...(s.workspaceSlug ? { workspaceSlug: s.workspaceSlug } : {}),
          ...(s.worktreePath ? { worktreePath: s.worktreePath } : {}),
          isOrchestrator: orchestratorIds.has(s.id),
          children: [],
        })
        const sortSiblings = (list: SessionDescriptor[]) =>
          [...list].sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0))

        let body: Record<string, unknown>
        switch (input.direction) {
          case "children": {
            const kids =
              input.depth !== undefined && input.depth < 1
                ? []
                : sortSiblings(childrenOf.get(nodeDesc.id) ?? []).map(toNode)
            body = { children: kids }
            break
          }
          case "parent": {
            const parent =
              nodeDesc.parentSessionId && idSet.has(nodeDesc.parentSessionId)
                ? toNode(rows.find(s => s.id === nodeDesc.parentSessionId)!)
                : null
            body = { parent }
            break
          }
          case "siblings": {
            const sibs = nodeDesc.parentSessionId
              ? sortSiblings(childrenOf.get(nodeDesc.parentSessionId) ?? [])
                  .filter(s => s.id !== nodeDesc.id)
                  .map(toNode)
              : []
            body = { siblings: sibs }
            break
          }
          case "ancestors": {
            const chain: SessionDescriptor[] = []
            let cur = nodeDesc.parentSessionId
            while (cur && idSet.has(cur)) {
              const desc = rows.find(s => s.id === cur)
              if (!desc) break
              chain.push(desc)
              if (input.depth !== undefined && chain.length >= input.depth) break
              cur = desc.parentSessionId
            }
            body = { ancestors: chain.map(toNode) }
            break
          }
          case "descendants": {
            // BFS from the node, at most `depth` levels deep (undefined =
            // unlimited). Only nodes inside the included set are attached, so
            // the nesting stops exactly at the cap.
            const included = new Set<string>([nodeDesc.id])
            let frontier: SessionDescriptor[] = [nodeDesc]
            let level = 0
            while (frontier.length > 0 && (input.depth === undefined || level < input.depth)) {
              const next: SessionDescriptor[] = []
              for (const f of frontier) {
                for (const c of sortSiblings(childrenOf.get(f.id) ?? [])) {
                  if (!included.has(c.id)) {
                    included.add(c.id)
                    next.push(c)
                  }
                }
              }
              frontier = next
              level++
            }
            const subtreeRoot = toNode(nodeDesc)
            const attach = (n: SessionTreeNode): SessionTreeNode => ({
              ...n,
              children: sortSiblings(childrenOf.get(n.id) ?? [])
                .filter(c => included.has(c.id))
                .map(toNode)
                .map(attach),
            })
            body = { tree: [attach(subtreeRoot)] }
            break
          }
          default: {
            body = {}
            break
          }
        }
        if (badgesFor) {
          if ("children" in body) body = { children: attachReviewBadges(body.children as SessionTreeNode[], badgesFor) }
          else if ("parent" in body) {
            const parent = body.parent as SessionTreeNode | null
            body = { parent: parent ? attachReviewBadges([parent], badgesFor)[0]! : null }
          } else if ("siblings" in body) body = { siblings: attachReviewBadges(body.siblings as SessionTreeNode[], badgesFor) }
          else if ("ancestors" in body) body = { ancestors: attachReviewBadges(body.ancestors as SessionTreeNode[], badgesFor) }
          else if ("tree" in body) body = { tree: attachReviewBadges(body.tree as SessionTreeNode[], badgesFor) }
        }
        return {
          content: [{ type: "text", text: JSON.stringify(body) }],
        }
      }
      const built = badgesFor ? attachReviewBadges(buildSessionTree(rows), badgesFor) : buildSessionTree(rows)
      // Collapse review-lane / workflow-stage roots under one synthetic
      // `reviews · <checkout>` parent per checkout — see groupNoiseRoots.
      // `byOrigin` is derived from the GROUPED tree so the companion view
      // always mirrors what `tree` shows.
      const tree = groupNoiseRoots(built)
      // Additive companion view: the same roots bucketed by `origin` so a
      // client can show "claude-code desktop vs vscode extension vs cron"
      // groups — the human-launched roots have no agent parent to nest under,
      // so origin is their only cluster key. `tree` is unchanged.
      const byOrigin = groupRootsByOrigin(tree)
      const body =
        input.groupByOrigin === false
          ? { tree }
          : { tree, byOrigin }
      return {
        content: [
          { type: "text", text: JSON.stringify(body) },
        ],
      }
    },
  )

  // ── session_queue_list ───────────────────────────────────────
  // After-the-fact inspection of a session's prompt FIFO: what's sitting in
  // the queue RIGHT NOW (origin, preview, queuedAt, position), not just the
  // enqueue-time acknowledgment `POST /sessions/:id/prompt` already echoes.
  // Position 0 is next to dispatch. Reads `registry.listQueuedPrompts`, the
  // same projection the HTTP route / GET /sessions/:id/queue serves, so the
  // MCP and REST surfaces can't drift. Migrated onto the AIP contract layer
  // (session_list's pattern): entries are COMPACT by default (id/origin/
  // preview/position; `queuedAt` stays behind `full: true`).
  const sessionQueueListSchema = z.object({
    ...sessionRefSchema(z),
  })
  registerPaginatedListTool<z.infer<typeof sessionQueueListSchema>, QueuedPromptView>({
    id: "session_queue_list",
    description:
      "List the prompts currently queued on a live session (its prompt FIFO — " +
      "prompts that arrived mid-turn with queueing enabled and are waiting " +
      "to dispatch once the current turn ends). Each entry carries `position` " +
      "(0 = next to dispatch), `origin` (who queued it: \"user\", \"agent " +
      "<sessionId>\", \"child <sessionId>\"), and `preview` (short text of the " +
      "message); pass `full: true` to also get `queuedAt`. " +
      "Pair with `session_queue_promote` (jump an " +
      "item to the front without touching the in-flight turn), " +
      "`session_queue_deliver` (interrupt the current turn and dispatch this " +
      "item NOW), and `session_queue_drop` (remove without delivering).",
    schema: sessionQueueListSchema,
    body: async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        throw new Error(`no session "${sessionRefQuery(input)}" found`)
      }
      // Subtree scoping (WP4/WP5): same gate as session_list/session_tree —
      // a scoped orchestrator only sees its own subtree's queues.
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(desc.id)) {
          throw new Error(
            `session "${desc.id}" is outside the caller's subtree`,
          )
        }
      }
      return registry.listQueuedPrompts(desc.id) ?? []
    },
    project: compactQueuedPromptView,
    keyOf: q => q.id,
    itemKey: "queue",
  })

  // ── session_queue_promote ──────────────────────────────────────
  // Reorder-only force: jump an already-queued item to the front WITHOUT
  // touching the in-flight turn. Distinct from `session_queue_deliver`.
  server.tool(
    "session_queue_promote",
    "Move an already-queued prompt to the FRONT of a session's queue (position 0, " +
      "next to dispatch once the current turn ends) WITHOUT cancelling or touching " +
      "the in-flight turn — a queue-reordering operation only. This is the " +
      "after-the-fact counterpart of `force` on `POST /sessions/:id/prompt`, but " +
      "acting on an item already in the queue. Distinct from `session_queue_deliver` " +
      "(which interrupts and dispatches immediately). The queueId comes from " +
      "`session_queue_list`.",
    {
      ...sessionRefSchema(z),
      queueId: z
        .string()
        .min(1)
        .describe("The queued item's id, from `session_queue_list`."),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) },
          ],
          isError: true,
        }
      }
      const result = registry.promoteQueuedPrompt(desc.id, input.queueId)
      if (!result.promoted) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no queued item "${input.queueId}" on session "${desc.id}"` }),
            },
          ],
          isError: true,
        }
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok: true, sessionId: desc.id, queueId: input.queueId, position: result.position }),
          },
        ],
      }
    },
  )

  // ── session_queue_deliver ──────────────────────────────────────
  // Deliver-now (interrupt): cancel the in-flight turn and dispatch a
  // SPECIFIC queued item as the new turn, removing it from the queue. The
  // "I need this NOW" op — deliberately distinct from promote.
  server.tool(
    "session_queue_deliver",
    "Immediately dispatch a SPECIFIC queued prompt by interrupting whatever " +
      "turn is currently running on the session and delivering this item as " +
      "the new turn (removing it from the queue). The \"I need this NOW\" op — " +
      "distinct from `session_queue_promote`, which only reorders and lets the " +
      "current turn finish. The delivered prompt opens with a one-line " +
      "`[agentproto]` notice telling the agent its turn was cut to deliver " +
      "it, not stopped; the rest of the queue drains FIFO once that turn " +
      "ends on its own. No-op (error) if the item is not in the queue. " +
      "The queueId comes from `session_queue_list`.",
    {
      ...sessionRefSchema(z),
      queueId: z
        .string()
        .min(1)
        .describe("The queued item's id, from `session_queue_list`."),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) },
          ],
          isError: true,
        }
      }
      try {
        const result = await registry.deliverQueuedPrompt(desc.id, input.queueId)
        if (!result.delivered) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: `no queued item "${input.queueId}" on session "${desc.id}"` }),
              },
            ],
            isError: true,
          }
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { ok: true, sessionId: desc.id, queueId: input.queueId, interrupted: result.interrupted },
                null,
                2,
              ),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            { type: "text", text: `session_queue_deliver: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        }
      }
    },
  )

  // ── session_queue_drop ─────────────────────────────────────────
  server.tool(
    "session_queue_drop",
    "Remove a prompt from a session's queue WITHOUT ever delivering it — it is " +
      "cancelled, not dispatched. Idempotent: an unknown session or an item that's " +
      "already gone (dispatched, removed, or never existed) reports `removed:false` " +
      "rather than erroring, matching the no-op-is-not-an-error shape of " +
      "`POST /sessions/:id/interrupt`. The queueId comes from `session_queue_list`.",
    {
      ...sessionRefSchema(z),
      queueId: z
        .string()
        .min(1)
        .describe("The queued item's id, from `session_queue_list`."),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) },
          ],
          isError: true,
        }
      }
      const { removed } = registry.removeQueuedPrompt(desc.id, input.queueId)
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { ok: true, sessionId: desc.id, queueId: input.queueId, removed },
              null,
              2,
            ),
          },
        ],
      }
    },
  )

  // ── session_bg_task_tail ─────────────────────────────────────────
  // A currently-running background task's info plus a tail of its output —
  // the MCP twin of `GET /sessions/:id/background-tasks/:taskId/tail`. See
  // `SessionsRegistry.readBackgroundTaskTail`'s doc for the taskId-only
  // (never a raw path) scoping that keeps this from becoming an arbitrary-
  // file-read tool. `taskId` comes from `SessionDescriptor.backgroundTasks`
  // (`session_list` / `session_get`'s `backgroundTasks` field).
  server.tool(
    "session_bg_task_tail",
    "Peek at a currently-RUNNING background task's output (a backgrounded " +
      "Bash command, a monitor, ...) — the last lines of its output file, " +
      "plus the task's own info (kind, description, status). Only works " +
      "while the task is still tracked as running on " +
      "`SessionDescriptor.backgroundTasks`; a settled task is dropped from " +
      "that list moments after it reports terminal status, so this errors " +
      "for one that already finished — use the `session:bg-task` event's " +
      "own `summary` for that instead. `taskId` comes from " +
      "`backgroundTasks` on `session_list` / `session_get`.",
    {
      ...sessionRefSchema(z),
      taskId: z
        .string()
        .min(1)
        .describe("The running task's id, from `SessionDescriptor.backgroundTasks`."),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) },
          ],
          isError: true,
        }
      }
      const result = registry.readBackgroundTaskTail(desc.id, input.taskId)
      if (!result) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `no running background task "${input.taskId}" on session "${desc.id}"`,
              }),
            },
          ],
          isError: true,
        }
      }
      return {
        content: [
          { type: "text", text: JSON.stringify({ ok: true, sessionId: desc.id, ...result }, null, 2) },
        ],
      }
    },
  )

  // ── worktree_status ─────────────────────────────────────────────
  // Read-only view of the repo's linked worktrees + their live PR
  // integration + the sessions that opened them. The heavy join is
  // delegated to an injected `listWorktreeStatuses` port so the runtime
  // stays free of `@agentproto/worktree`. Migrated onto the AIP contract
  // layer (session_list's pattern): entries are COMPACT by default (the
  // per-session roster stays behind `full: true`).

  const worktreeStatusSchema = z.object({
    repoRoot: z
      .string()
      .optional()
      .describe(
        "Absolute path to the git repo root whose worktrees to list. " +
          "Wins over `workspaceSlug` when both are set."
      ),
    workspaceSlug: z
      .string()
      .optional()
      .describe(
        "Workspace slug from `agentproto workspace list`. Resolves the " +
          "repo root via the active workspace when omitted."
      ),
    openOnly: mcpBool
      .optional()
      .describe(
        "When true, only return worktrees whose `pr.state` is `open`. " +
          "Default false."
      ),
    ...sessionRefSchema(z),
  })
  registerPaginatedListTool<z.infer<typeof worktreeStatusSchema>, WorktreeStatusView>({
    id: "worktree_status",
    description:
      "List the linked git worktrees for a repo and their live PR/session " +
      "linkage. Each entry includes path, branch, class, reclaimability, " +
      "dirty flag, ahead/behind vs the base branch, PR state/number/url, " +
      "the sessions whose cwd sits in the worktree, and liveness. Use this " +
      "to power a 'PRs in progress + linked sub-agents' panel. Pass " +
      "`openOnly: true` to surface only worktrees whose PR is still open, " +
      "or `sessionId`/`idOrName`/`slug` to read just the one worktree a " +
      "session runs in. " +
      "COMPACT BY DEFAULT: each entry carries path/branch/class/reclaimable/" +
      "dirty/changes/base/pr/liveness; pass `full: true` to also get the " +
      "per-session roster (`sessions[]`).",
    schema: worktreeStatusSchema,
    body: async input => {
      if (!listWorktreeStatuses) {
        throw new Error(
          "worktree_status is not enabled — the daemon was started without " +
            "a worktree status lister. The host must wire `listWorktreeStatuses` " +
            "in createGateway.",
        )
      }

      if (input.sessionId !== undefined || input.idOrName !== undefined || input.slug !== undefined) {
        const desc = resolveSessionDesc(registry, input)
        if (!desc) throw new Error(`worktree_status: no session "${sessionRefQuery(input)}"`)
        const scope = sessionWorktreeScope(desc)
        if (!scope) return []
        return listWorktreeStatuses(scope.repoRoot, { paths: [scope.worktreePath] })
      }

      const resolved = await resolveWorktreeQueryRoot({
        repoRoot: input.repoRoot,
        workspaceSlug: input.workspaceSlug,
      })
      if (!resolved.ok) {
        throw new Error(resolved.error)
      }

      let worktrees = await listWorktreeStatuses(resolved.repoRoot)
      if (input.openOnly) {
        worktrees = worktrees.filter(w => w.pr?.state === "open")
      }
      return worktrees
    },
    project: compactWorktreeStatus,
    keyOf: w => w.path,
    itemKey: "worktrees",
  })

  // ── worktree_gc ──────────────────────────────────────────────────
  // The transport surface over the `gc` engine (`planGc` / `applyGc` in
  // `@agentproto/worktree`). All classification + safety logic lives in the
  // engine and is untouched here: `reclaim` fires when the branch is
  // integrated AND the tree is clean — or dirty only with dirt a fresh proof
  // shows carries no work (restored before the non-force remove); an OPEN PR
  // is always `hold` and never touched, and any other dirty-but-integrated
  // worktree is only ever archived with `salvageDirty`. This tool defaults to
  // a DRY RUN — `apply` is false unless explicitly set — and delegates every
  // fact and mutation to the injected `runWorktreeGc` port.

  server.tool(
    "worktree_gc",
    "Garbage-collect the linked git worktrees for a repo. DEFAULTS TO A DRY " +
      "RUN: with `apply` false (the default) it returns the plan — each " +
      "worktree classified as `reclaim` (merged/fresh + clean, or an " +
      "integrated idle tree whose dirt provably carries no work → safe to " +
      "remove), `salvage` (integrated but dirty beyond that), or `hold` " +
      "(open PR, live sessions, a recently-touched git index, or anything " +
      "unresolved) — " +
      "and mutates nothing. Pass " +
      "`apply: true` to execute: `reclaim` entries are removed and their " +
      "branch deleted, and `salvage` entries are archived first (only when " +
      "`salvageDirty` is also true), never silently discarded. `hold` " +
      "entries are never touched. Each entry is re-classified from scratch " +
      "immediately before it is touched, so a plan that has gone stale is " +
      "refused rather than acted on. A plan with forge lookups (or an apply " +
      "over many worktrees) can take minutes: this call waits up to 25 s " +
      "(`waitMs`), then returns `{ jobId, status: \"running\", followUp }` — " +
      "poll `worktree_gc_status` with that jobId. The run keeps going in the " +
      "background either way.",
    {
      repoRoot: z
        .string()
        .optional()
        .describe(
          "Absolute path to the git repo root whose worktrees to gc. " +
            "Wins over `workspaceSlug` when both are set."
        ),
      workspaceSlug: z
        .string()
        .optional()
        .describe(
          "Workspace slug from `agentproto workspace list`. Resolves the " +
            "repo root via the active workspace when omitted."
        ),
      apply: mcpBool
        .optional()
        .describe(
          "When true, EXECUTE the plan (reclaim/salvage). Default false — a " +
            "dry run that returns the plan and mutates nothing."
        ),
      salvageDirty: mcpBool
        .optional()
        .describe(
          "When true, archive (snapshot-then-remove) every `salvage`-class " +
            "worktree during `apply`. Default false — salvage entries are " +
            "left untouched. Ignored on a dry run."
        ),
      includeDetached: mcpBool
        .optional()
        .describe(
          "Accepted for compatibility; it no longer widens anything. A clean, " +
            "idle detached worktree is reclaimed only when its HEAD is proven " +
            "in base (ancestor, squash, patch, or a merged PR's head), with or " +
            "without this flag; otherwise it is held."
        ),
      noisePaths: z
        .array(z.string())
        .optional()
        .describe(
          "Worktree-relative paths whose dirt is known noise (a worktree dirty " +
            "ONLY on these counts as clean). Default `.opencode/package-lock.json`; " +
            "pass [] to disable."
        ),
      ignoredArtifacts: z
        .array(z.string())
        .optional()
        .describe(
          "Basenames (and `*.ext` globs) of gitignored entries that are " +
            "reconstructible build artifacts (node_modules, dist, caches). A " +
            "worktree holding ignored entries matching NO pattern counts as " +
            "dirty — it salvages (or holds), never reclaims, so an ignored " +
            "data directory cannot be deleted with a worktree git reads as " +
            "clean. Default: the engine's built-in list; an explicit list " +
            "REPLACES it (pass the defaults plus yours to extend); `[]` " +
            "treats EVERY ignored entry as dirt."
        ),
      activeMinutes: mcpNumber
        .optional()
        .describe(
          "Recency window, in minutes, for the recent-activity guard: a " +
            "worktree whose own git index was written within it holds with " +
            "reason `recent-activity` instead of reclaiming/salvaging (plan " +
            "time and again immediately before apply touches anything). " +
            "Default 60. Pass 0 to disable the guard."
        ),
      expectedPlan: z
        .array(z.record(z.string(), z.unknown()))
        .optional()
        .describe(
          "The `plan` array of an earlier dry run. With `apply: true`, THIS plan " +
            "is applied instead of planning afresh, and every entry is " +
            "re-checked (branch, HEAD, git index, live sessions) against it " +
            "right before it is touched: an entry that changed since is " +
            "skipped as `skipped-stale` with the reason. Omit to plan and apply in one call."
        ),
      reviewedPaths: z
        .array(z.string())
        .optional()
        .describe(
          "Reviewed tier, with `apply: true`: `hold`-class worktrees at these paths are " +
            "removed WORKTREE ONLY (`removed-keep-branch`, the branch is kept for " +
            "`branch_gc`'s reviewed rung and line-coverage guard) when, re-checked right " +
            "before the removal, they are unchanged since the plan, clean, idle, with no " +
            "open PR, and the branch verdict store holds an agreeing verdict for the exact " +
            "tip. Otherwise `skipped-stale` with the reason."
        ),
      wait: mcpBool
        .optional()
        .describe(
          "false ⇒ return a jobId immediately; poll `worktree_gc_status`. " +
            "true ⇒ block until the gc finishes (no background fallback). " +
            "Default: wait up to `waitMs`, then fall back to background."
        ),
      waitMs: mcpNumber
        .optional()
        .describe(
          "Block at most this many milliseconds, then fall back to background. " +
            "Default 25000."
        ),
    },
    async input => {
      if (!runWorktreeGc) {
        return {
          content: [
            {
              type: "text",
              text:
                "worktree_gc is not enabled — the daemon was started without " +
                "a worktree gc runner. The host must wire `runWorktreeGc` " +
                "in createGateway.",
            },
          ],
          isError: true,
        }
      }

      const resolved = await resolveWorktreeQueryRoot({
        repoRoot: input.repoRoot,
        workspaceSlug: input.workspaceSlug,
      })
      if (!resolved.ok) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: resolved.error }),
            },
          ],
          isError: true,
        }
      }

      try {
        const expectedPlan = parseExpectedPlan(input.expectedPlan)
        const { job, promise } = worktreeGcJobs.start(report =>
          runWorktreeGc({
            repoRoot: resolved.repoRoot,
            apply: input.apply === true,
            salvageDirty: input.salvageDirty === true,
            includeDetached: input.includeDetached === true,
            // The daemon's own live in-memory registry, not a disk re-read —
            // see `livingSessionCwds`'s doc.
            protectedPaths: livingSessionCwds(registry),
            ...(input.noisePaths ? { noisePaths: input.noisePaths } : {}),
            ...(input.ignoredArtifacts ? { ignoredArtifacts: input.ignoredArtifacts } : {}),
            ...(typeof input.activeMinutes === "number" ? { activeMinutes: input.activeMinutes } : {}),
            ...(expectedPlan ? { expectedPlan } : {}),
            ...(input.reviewedPaths?.length ? { reviewedPaths: input.reviewedPaths } : {}),
            onProgress: (done, total, path) => report({ done, total, current: path }),
          })
        )
        if (input.wait === false) {
          return { content: [{ type: "text", text: JSON.stringify(worktreeGcBackgroundView(job)) }] }
        }
        const waitMs = input.wait === true ? undefined : (input.waitMs ?? BACKGROUND_DEFAULT_WAIT_MS)
        if (waitMs !== undefined && (await timedOutWaiting(promise, waitMs))) {
          return { content: [{ type: "text", text: JSON.stringify(worktreeGcBackgroundView(job)) }] }
        }
        const result = await promise
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `worktree_gc failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "worktree_gc_status",
    "Poll a worktree_gc run that fell back to the background (`wait: false`, " +
      "or it outlasted `waitMs`). While running: status + elapsed time and " +
      "`followUp.pollAfterMs`. When done: the same result `worktree_gc` " +
      "returns inline (plan or outcomes), also saved at `resultPath`. When " +
      "failed: the error.",
    {
      jobId: z.string().describe("Job id returned by `worktree_gc` (`wgc_…`)."),
    },
    async input => backgroundStatusResult("worktree_gc", worktreeGcJobs, input.jobId),
  )

  const branchGcKind = z.enum(["local", "remote", "orphan"])
  server.tool(
    "branch_gc",
    "Garbage-collect a repo's branches. DEFAULTS TO A DRY RUN: returns a plan " +
      "classifying every local branch, base-remote branch and orphan tracking " +
      "ref (refs/remotes/<ns>/* of a removed remote) as `reclaim` (work " +
      "provably in base: the head commit of a merged PR, merged, " +
      "squash-merged, patch-merged or content-merged; or an orphan ref whose " +
      "tip is a `refs/pull/<N>/head` of the base remote, `forge-mirror`), " +
      "`review` (unmerged, old enough, not protected — carries coverage, the " +
      "files not provably in base and `lineCoverage` (share of added lines " +
      "already in base) for a reviewer), or " +
      "`hold` (base/protected, checked out in a worktree or its remote twin, " +
      "open PR head, PR check unavailable, or younger than `minAgeDays`). " +
      "`apply: true` (requires explicit `scopes`) deletes only `reclaim` " +
      "entries, re-classifying each right before deleting it, and returns " +
      "the path of a restore log (sha + re-create command per deleted ref) " +
      "plus a top-level `status` and an `applySummary` (deleted / skipped / " +
      "failed counts per scope, and the restore log path). " +
      "A plan can take minutes on a big repo: as an MCP caller, pass " +
      "`wait: false` (or `waitMs: 40000`) and poll `branch_gc_status` with " +
      "the returned jobId instead of blocking. A `wait: false` (or `waitMs` " +
      "timed-out) response returns a jobId plus a `followUp` block naming the " +
      "poll tool and cadence — poll `branch_gc_status` with that jobId. " +
      "The finished reply is COMPACT by default: the summary (ref counts per " +
      "kind plus `distinct` branch-name counts), the plan metadata and one " +
      "page of entries (name, kind, sha, class, status, reclaimReason / " +
      "mergedPr / mergedPrMatch / holdReason / lineCoverage.pct / verdictGuard / headPr " +
      "when set), default 100 rows with `page.nextCursor`; pass it back as " +
      "`cursor` to read the next page of the SAME run (no re-run; the cursor " +
      "keeps the `section`, `classes`, `limit` and `full` it was created with). An " +
      "apply pages its outcomes by default (the large plan entries stay on " +
      "disk; pass `section: \"entries\"` to page those instead) and keeps the " +
      "restore log and `applySummary`. `fields` keeps only the named keys of " +
      "each full entry, `classes` filters entries, `full: true` returns whole " +
      "rows (alone: the whole unpaged result).",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo. Wins over `workspaceSlug`."),
      workspaceSlug: z
        .string()
        .optional()
        .describe("Workspace slug from `agentproto workspace list`. The active workspace when omitted."),
      base: z
        .string()
        .optional()
        .describe("Base ref the work must be in. Default: the remote's default branch (`origin/HEAD`, else `origin/main` or `origin/master` when they exist); a repo with none fails with `no base`."),
      scopes: z
        .array(branchGcKind)
        .optional()
        .describe("Ref kinds to consider: local, remote, orphan. Default all three for a plan; REQUIRED for apply."),
      minAgeDays: mcpNumber
        .optional()
        .describe("Unmerged refs younger than this many days are held. Default 3."),
      includeReviewed: mcpBool
        .optional()
        .describe(
          "When true, a `review` ref whose stored verdict (branch_gc_verdict) has gate.agree=true for the SAME tip sha becomes `reclaim` (`reviewed`) — unless its line coverage is under `minLineCoverage`, then it stays `review` with `verdictGuard` (apply reports `refused-guard`). Below the guard, the `verified-pr` pass still reclaims a superseded verdict whose cited PR the forge confirms merged into base and that explains every uncovered file (`verifiedPr` on the entry and outcome; `verifiedPrRefusal` says why it did not). Default false.",
        ),
      requireOperatorBelowGuard: mcpBool
        .optional()
        .describe("Turn the `verified-pr` pass off: below `minLineCoverage` only an operator approval reclaims. Default false."),
      minLineCoverage: mcpNumber
        .optional()
        .describe("Percent (0-100) of a tip's added lines that must already be in base for `includeReviewed` to honour an agreeing verdict. Default 95."),
      anchor: z.string().optional().describe("Explicit anchor commit for a re-rooted base. Auto-detected when omitted."),
      fetch: mcpBool
        .optional()
        .describe("`false` skips `git fetch --prune` of the base remote (plan and apply), e.g. offline: every `remote` ref is then held (`stale-remote-refs`) unless FETCH_HEAD shows that remote was fetched within `maxFetchAgeHours`. A failed fetch always holds them. Default true."),
      maxFetchAgeHours: mcpNumber
        .optional()
        .describe("With `fetch: false`: every `remote` ref is held (`stale-remote-refs`) when the base remote's last fetch (FETCH_HEAD) is older than this many hours. Default 24."),
      apply: mcpBool.optional().describe("When true, EXECUTE the plan for `scopes`. Default false — a dry run."),
      wait: mcpBool
        .optional()
        .describe("Block until the gc finishes (default true — today's behaviour). false ⇒ return a jobId immediately; poll `branch_gc_status`."),
      waitMs: mcpNumber
        .optional()
        .describe("Block at most this many milliseconds, then fall back to background: returns `{ jobId, status: \"running\" }` to poll with `branch_gc_status`. Only meaningful with the default `wait: true`."),
      full: mcpBool
        .optional()
        .describe("Whole rows instead of the compact projection. Alone (no `fields`/`classes`/`section`/`limit`/`cursor`): the whole unpaged result. Default false."),
      fields: z.array(z.string()).optional().describe("Entries only: keep only these keys of each full entry (e.g. [\"name\", \"sha\", \"residualFiles\"])."),
      classes: z
        .array(z.enum(["reclaim", "review", "hold"]))
        .optional()
        .describe("Entries only: keep only entries of these classes (e.g. [\"review\"]). Counts in `summary` are unaffected."),
      section: z
        .enum(["entries", "outcomes"])
        .optional()
        .describe("Which list to page: plan `entries` or apply `outcomes`. Default `entries` for a plan, `outcomes` for an apply."),
      limit: mcpNumber.optional().describe(`Rows per page. Default 100, max ${BRANCH_GC_PAGE_MAX}.`),
      cursor: z
        .string()
        .optional()
        .describe("`page.nextCursor` from a previous reply: returns the next page of THAT run and slice without re-running the gc. The cursor's `section`/`classes`/`limit` win over any passed here, and a cursor made with `full: true` keeps whole rows; `fields` still shapes entries."),
    },
    async input => {
      const reply: BranchGcReplyInput = {
        ...(input.full !== undefined ? { full: input.full } : {}),
        ...(input.fields ? { fields: input.fields } : {}),
        ...(input.classes ? { classes: input.classes } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.section ? { section: input.section } : {}),
      }
      if (input.cursor !== undefined) {
        // Page an earlier run from its stored result, in memory or on disk.
        try {
          const { jobId, offset, section, classes, limit, full } = decodeBranchGcCursor(input.cursor)
          const job = branchGcJobs.get(jobId)
          const stored = job?.result ?? (await branchGcJobs.readResultFile(jobId))
          if (!stored) {
            return {
              content: [{ type: "text", text: `branch_gc: the run behind this cursor ('${jobId}') is gone; call branch_gc again without \`cursor\`.` }],
              isError: true,
            }
          }
          const page: BranchGcReplyInput = {
            ...reply,
            offset,
            ...(section !== undefined ? { section } : {}),
            ...(classes !== undefined ? { classes } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(full ? { full } : {}),
          }
          return { content: [{ type: "text", text: JSON.stringify(branchGcReply(stored, page, jobId)) }] }
        } catch (err) {
          return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true }
        }
      }
      if (!runBranchGc) {
        return {
          content: [
            {
              type: "text",
              text:
                "branch_gc is not enabled — the daemon was started without a " +
                "branch gc runner. The host must wire `runBranchGc` in createGateway.",
            },
          ],
          isError: true,
        }
      }
      const resolved = await resolveWorktreeQueryRoot({
        repoRoot: input.repoRoot,
        workspaceSlug: input.workspaceSlug,
      })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      if (input.apply === true && !input.scopes?.length) {
        return {
          content: [{ type: "text", text: "branch_gc: `apply: true` requires explicit `scopes` (any of local, remote, orphan)." }],
          isError: true,
        }
      }
      try {
        const runInput: BranchGcRunInput = {
          repoRoot: resolved.repoRoot,
          apply: input.apply === true,
          includeReviewed: input.includeReviewed === true,
          ...(input.base ? { base: input.base } : {}),
          ...(input.scopes?.length ? { scopes: input.scopes } : {}),
          ...(input.minAgeDays !== undefined ? { minAgeDays: input.minAgeDays } : {}),
          ...(input.minLineCoverage !== undefined ? { minLineCoverage: input.minLineCoverage } : {}),
          ...(input.requireOperatorBelowGuard === true ? { requireOperatorBelowGuard: true } : {}),
          ...(input.anchor ? { anchor: input.anchor } : {}),
          ...(input.maxFetchAgeHours !== undefined ? { maxFetchAgeHours: input.maxFetchAgeHours } : {}),
          ...(input.fetch === false ? { fetch: false } : {}),
        }
        const { job, promise } = branchGcJobs.start(async () => withBranchGcApplySummary(await runBranchGc(runInput)))
        if (input.wait === false) {
          return { content: [{ type: "text", text: JSON.stringify(branchGcBackgroundView(job)) }] }
        }
        if (input.waitMs !== undefined && (await timedOutWaiting(promise, input.waitMs))) {
          return { content: [{ type: "text", text: JSON.stringify(branchGcBackgroundView(job)) }] }
        }
        const result = await promise
        return { content: [{ type: "text", text: JSON.stringify(branchGcReply(result, reply, job.id)) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `branch_gc failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "branch_gc_status",
    "Poll a branch_gc run started with `wait: false` (or one that fell back to " +
      "the background via `waitMs`). While running: status + elapsed time. When " +
      "done: the plan's own summary (plus, for an apply, `applySummary` — " +
      "deleted/skipped/failed per scope and the restore log path) and the path " +
      "of the full result saved on disk (`resultPath`). The full result is " +
      "too big to return whole, so `full: true` (or any of `section`, " +
      "`classes`, `scopes`, `results`, `limit`, `cursor`) returns ONE filtered " +
      "page of it: `result` (summary + plan metadata + the selected list) and " +
      "`page { section, total, returned, nextCursor }` — default 100 rows, " +
      "pass `nextCursor` back as `cursor` for the next page. Use " +
      "`classes: [\"reclaim\"]` to see only what an apply would delete. " +
      "While running the view carries `followUp.pollAfterMs` (poll every " +
      "30 s). When failed: the error.",
    {
      jobId: z.string().describe("Job id returned by `branch_gc` (`bgc_…`)."),
      full: mcpBool.optional().describe("Include a filtered/paged slice of the full result (see description). Implied by any other slice param. Default false."),
      section: z
        .enum(["entries", "outcomes"])
        .optional()
        .describe("Which list to return: plan `entries` or apply `outcomes`. Default `entries` for a plan, `outcomes` for an apply."),
      classes: z
        .array(z.enum(["reclaim", "review", "hold"]))
        .optional()
        .describe("Entries only: keep these classes (e.g. [\"reclaim\"])."),
      scopes: z.array(branchGcKind).optional().describe("Keep these ref kinds (local, remote, orphan)."),
      results: z
        .array(
          z.enum(["deleted", "held", "skipped-review", "refused-guard", "aborted-moved", "aborted-vanished", "aborted-reclassified", "failed"]),
        )
        .optional()
        .describe("Outcomes only: keep these outcome results."),
      limit: mcpNumber.optional().describe(`Rows per page. Default 100, max ${BRANCH_GC_PAGE_MAX}.`),
      cursor: z
        .string()
        .optional()
        .describe("`page.nextCursor` from the previous `branch_gc_status` page (not a `branch_gc` cursor: the two formats are not interchangeable)."),
    },
    async input => {
      const wantsSlice =
        input.full === true ||
        input.section !== undefined ||
        input.classes !== undefined ||
        input.scopes !== undefined ||
        input.results !== undefined ||
        input.limit !== undefined ||
        input.cursor !== undefined
      const slice: BranchGcResultSliceInput | undefined = wantsSlice
        ? {
            ...(input.section ? { section: input.section } : {}),
            ...(input.classes ? { classes: input.classes } : {}),
            ...(input.scopes ? { scopes: input.scopes } : {}),
            ...(input.results ? { results: input.results } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
          }
        : undefined
      const doneView = (...args: Parameters<typeof branchGcDoneView>): { content: Array<{ type: "text"; text: string }>; isError?: boolean } => {
        try {
          return { content: [{ type: "text", text: JSON.stringify(branchGcDoneView(...args)) }] }
        } catch (err) {
          return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true }
        }
      }
      const job = branchGcJobs.get(input.jobId)
      if (!job) {
        // The map is per-process: an id from a prior daemon lifetime (or one
        // whose map entry was already evicted) is not in it — but the job's
        // full result is still on disk. Fall back to the result file before
        // declaring the job lost.
        const parsed = await branchGcJobs.readResultFile(input.jobId)
        if (!parsed) {
          return {
            content: [
              {
                type: "text",
                text: `branch_gc job '${input.jobId}' not found (no running job and no result file at ${branchGcJobs.resultPathFor(input.jobId)})`,
              },
            ],
            isError: true,
          }
        }
        return doneView(input.jobId, branchGcJobs.resultPathFor(input.jobId), parsed, slice)
      }
      if (job.status !== "done") {
        return { content: [{ type: "text", text: JSON.stringify(branchGcJobs.progressView(job)) }] }
      }
      return doneView(job.id, job.resultPath, job.result!, slice, job.endedAt)
    },
  )

  server.tool(
    "sandbox_checkpoint_gc",
    "Garbage-collect stale `agentproto-checkpoint/*` refs on a repo's remote " +
      "(the uncommitted-work snapshots a dead sandbox left behind). DEFAULTS " +
      "TO A DRY RUN and classifies every ref against its work branch: `safe` " +
      "(the work it rescued is provably elsewhere — the work branch's PR is " +
      "merged/closed, or the snapshot's content is verbatim in the work " +
      "branch/base, or the parent merged plus the snapshot was clean, or " +
      "squash-/patch-merged), `keep` (no proof — possibly the only copy of " +
      "that work), or `unknown` (objects not fetched / no adjudication base). " +
      "`apply: true` deletes only `safe` refs, RE-PLANNING and " +
      "re-classifying every ref immediately before deleting it, and returns " +
      "`applySummary` (deleted/skipped/failed) plus the full result saved to " +
      "`resultPath`. A sweep can outlast an MCP caller's timeout: pass " +
      "`wait: false` (or `waitMs`) and poll `sandbox_checkpoint_gc_status` " +
      "with the returned jobId.",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo. Wins over `workspaceSlug`."),
      workspaceSlug: z
        .string()
        .optional()
        .describe("Workspace slug from `agentproto workspace list`. The active workspace when omitted."),
      remote: z.string().optional().describe("Remote to sweep. Default `origin`."),
      base: z.string().optional().describe("Content adjudication base. Default the repo's detected default branch as `origin/<default>`."),
      apply: mcpBool.optional().describe("When true, EXECUTE the fresh plan and delete `safe` refs. Default false — a dry run."),
      wait: mcpBool
        .optional()
        .describe("Block until the sweep finishes (default true). false ⇒ return a jobId immediately; poll `sandbox_checkpoint_gc_status`."),
      waitMs: mcpNumber
        .optional()
        .describe("Block at most this many milliseconds, then fall back to background: returns `{ jobId, status: \"running\" }` to poll with `sandbox_checkpoint_gc_status`. Only meaningful with the default `wait: true`."),
    },
    async input => {
      if (!runSandboxCheckpointGcSweep) {
        return {
          content: [
            {
              type: "text",
              text:
                "sandbox_checkpoint_gc is not enabled — the daemon was started " +
                "without a sandbox checkpoint gc runner. The host must wire " +
                "`runSandboxCheckpointGcSweep` in createGateway.",
            },
          ],
          isError: true,
        }
      }
      const resolved = await resolveWorktreeQueryRoot({
        repoRoot: input.repoRoot,
        workspaceSlug: input.workspaceSlug,
      })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      try {
        const runInput: SandboxCheckpointGcRunInput = {
          repoRoot: resolved.repoRoot,
          apply: input.apply === true,
          ...(input.base ? { base: input.base } : {}),
          ...(input.remote ? { remote: input.remote } : {}),
        }
        const { job, promise } = sandboxCheckpointGcJobs.start(async () =>
          withSandboxCheckpointGcApplySummary(await runSandboxCheckpointGcSweep(runInput)),
        )
        if (input.wait === false) {
          return { content: [{ type: "text", text: JSON.stringify(sandboxCheckpointGcBackgroundView(job)) }] }
        }
        if (input.waitMs !== undefined && (await timedOutWaiting(promise, input.waitMs))) {
          return { content: [{ type: "text", text: JSON.stringify(sandboxCheckpointGcBackgroundView(job)) }] }
        }
        const result = await promise
        return { content: [{ type: "text", text: JSON.stringify(result) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `sandbox_checkpoint_gc failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "sandbox_checkpoint_gc_status",
    "Poll a sandbox_checkpoint_gc run started with `wait: false` (or one that " +
      "fell back to the background via `waitMs`). While running: status + " +
      "elapsed time. When done: the plan's `summary` (safe/keep/unknown " +
      "counts; plus `applySummary` deleted/skipped/failed on an apply) and the " +
      "path of the full result saved on disk (`resultPath`). While running " +
      "the view carries `followUp.pollAfterMs` (poll every 30 s). When failed: " +
      "the error.",
    {
      jobId: z.string().describe("Job id returned by `sandbox_checkpoint_gc` (`scg_…`)."),
    },
    async input => {
      const job = sandboxCheckpointGcJobs.get(input.jobId)
      if (!job) {
        // A job from a prior daemon lifetime is not in the map, but its full
        // result is still on disk — fall back to the file before declaring it lost.
        const parsed = await sandboxCheckpointGcJobs.readResultFile(input.jobId)
        if (!parsed) {
          return {
            content: [
              {
                type: "text",
                text: `sandbox_checkpoint_gc job '${input.jobId}' not found (no running job and no result file at ${sandboxCheckpointGcJobs.resultPathFor(input.jobId)})`,
              },
            ],
            isError: true,
          }
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                sandboxCheckpointGcDoneView(
                  input.jobId,
                  sandboxCheckpointGcJobs.resultPathFor(input.jobId),
                  parsed,
                ),
              ),
            },
          ],
        }
      }
      if (job.status !== "done") {
        return { content: [{ type: "text", text: JSON.stringify(sandboxCheckpointGcJobs.progressView(job)) }] }
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(sandboxCheckpointGcDoneView(job.id, job.resultPath, job.result!, job.endedAt)),
          },
        ],
      }
    },
  )

  server.tool(
    "sandbox_list",
    "List the boxes every concrete sandbox provider still holds, tagged " +
      "with their provider and optionally joined with usage windows. " +
      "Deduplicates on provider + id and merges duplicate rows. Each " +
      "provider is read independently: one that is unavailable, cannot " +
      "enumerate its boxes, or throws is reported in `notScanned`/`errors` " +
      "and never fails the call or hides another provider's rows. `totals` " +
      "sums active/vcpu/gib seconds and EUR cost; a window with no cost " +
      "model is excluded and sets `totals.costPartial`. Defaults to every " +
      "concrete provider (`auto` is never listed) and, with no `from`/`to`, " +
      "to the last 24 hours of usage.",
    {
      providers: z
        .array(z.string())
        .optional()
        .describe("Provider slugs to list. Defaults to every concrete provider."),
      includeUsage: mcpBool
        .optional()
        .describe("Also read usage windows from each provider that has a usage ledger. Default false."),
      from: z.string().optional().describe("Usage window start (ISO-8601). Defaults to 24h before `to`."),
      to: z.string().optional().describe("Usage window end (ISO-8601). Defaults to now."),
    },
    async input => {
      try {
        const resolveProvider =
          opts.resolveSandboxProvider ??
          makeSandboxResolver(makeSandboxCredsStore())
        const result = await collectSandboxInventory({
          ...(input.providers && input.providers.length > 0 ? { providers: input.providers } : {}),
          resolveProvider,
          includeUsage: input.includeUsage === true,
          ...(input.from !== undefined ? { from: input.from } : {}),
          ...(input.to !== undefined ? { to: input.to } : {}),
        })
        return { content: [{ type: "text", text: JSON.stringify(result) }] }
      } catch (err) {
        return {
          content: [
            { type: "text", text: `sandbox_list failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "sandbox_gc",
    "Reap ORPHAN sandbox boxes: boxes a PROVIDER's control plane still " +
      "holds (and still charges RAM for) that the daemon's sandbox registry " +
      "never knew and that no LIVE session references. The computer " +
      "controller is the case that matters: a stale box keeps its memory " +
      "(and its session slots) pinned on the host, and every later launch " +
      "then fails with \"host capacity\". A box held by a live session is " +
      "NEVER a candidate, and neither is a box that is younger than the " +
      "15-minute grace window or that the provider still counts a session " +
      "on (`includeAttached` lifts that last check). DEFAULTS TO A DRY " +
      "RUN: it lists the orphan boxes " +
      "with their state, age (when known) and the RAM they hold (when the " +
      "provider reports it). `apply: true` deletes them on the provider, " +
      "forced, because a stale provider-side session slot would otherwise " +
      "make the provider refuse the destroy. One provider failing (a " +
      "controller that is down) is reported as `providerErrors` and never " +
      "stops the sweep of the others. By default only `computer` is swept: " +
      "its controller scopes boxes to this daemon's tenant. `e2b` is on a " +
      "shared account and its provider writes no daemon marker at boot, so " +
      "it is NEVER swept (even when named explicitly) and is reported in " +
      "`notScanned`: every other daemon's, machine's or CI's box would " +
      "otherwise look like an orphan here.",
    {
      apply: mcpBool
        .optional()
        .describe("When true, DELETE the orphan boxes on their provider (forced). Default false - a dry run."),
      includeAttached: mcpBool
        .optional()
        .describe(
          "When true, ALSO propose the boxes the provider still counts an " +
            "attached session on (the default is to leave them alone: they may be in use).",
        ),
      providers: z
        .array(z.string())
        .optional()
        .describe(
          "Provider slugs to sweep. Defaults to `computer` only (its " +
            "controller scopes boxes to this daemon's tenant). `e2b` is " +
            "refused with a `notScanned` reason because it writes no daemon " +
            "marker and its account is shared.",
        ),
    },
    async input => {
      try {
        const resolveProvider =
          opts.resolveSandboxProvider ??
          makeSandboxResolver(makeSandboxCredsStore())
        const liveSessions = registry
          .list({ includeArchived: false })
          .map(s => ({
            id: s.id,
            status: s.status,
            ...(s.sandboxId !== undefined ? { sandboxId: s.sandboxId } : {}),
          }))
        const pass = await runSandboxOrphanGcPass({
          resolveProvider: async slug => {
            const handle = await resolveProvider(slug)
            if (!handle) return null
            return handle as unknown as SandboxGcProviderHandle
          },
          providerSlugs:
            input.providers && input.providers.length > 0
              ? input.providers
              : DEFAULT_SANDBOX_GC_PROVIDER_SLUGS,
          registryBoxIds: new Set(readSandboxLedger().map(e => e.sandboxId)),
          liveBoxIds: liveSessionBoxIds(liveSessions),
          includeAttached: input.includeAttached === true,
          apply: input.apply === true,
        })
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                applied: input.apply === true,
                candidates: pass.candidates,
                providerErrors: pass.providerErrors,
                scanned: pass.scanned,
                notScanned: pass.notScanned,
                deleted: pass.deleted,
                failed: pass.failed,
              }),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            { type: "text", text: `sandbox_gc failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        }
      }
    },
  )

  const branchVerdictEnum = z.enum(["obsolete", "superseded", "salvage", "in-progress", "unclear"])
  server.tool(
    "branch_gc_verdict",
    "Record one reviewer verdict for a branch tip, keyed by repo + tip sha " +
      "(a verdict for a tip that later moves is ignored). `gate.agree: true` " +
      "is what lets `branch_gc` with `includeReviewed` reclaim an unmerged " +
      "ref, and it must cite evidence. An `operator` block records a human " +
      "approval that bypasses `branch_gc`'s line-coverage guard for this " +
      "exact tip (recorded with `recordedAt`); it is accepted only on the " +
      "operator surface, never from an agent session. This tool only stores " +
      "verdicts; it never deletes anything.",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo. Wins over `workspaceSlug`."),
      workspaceSlug: z.string().optional().describe("Workspace slug. The active workspace when omitted."),
      name: z.string().describe("Branch name the verdict is about (informational; the key is the sha)."),
      sha: z.string().describe("Full tip sha that was reviewed."),
      triage: z.object({
        verdict: branchVerdictEnum,
        confidence: mcpNumber.describe("0..1"),
        reason: z.string(),
        salvage: z.string().optional().describe("What is worth keeping, if anything."),
        prTitle: z.string().optional().describe("salvage only: the PR title you propose for the work worth keeping (max 120 chars, imperative, no trailing period)."),
      }),
      gate: z
        .object({
          agree: mcpBool.describe("true only if deleting the branch loses nothing of value"),
          verdict: branchVerdictEnum,
          reason: z.string(),
          evidence: z.array(z.string()).describe("Concrete shas/paths. Required non-empty when agree is true."),
        })
        .optional(),
      landedIn: z
        .array(
          z.object({
            pr: mcpNumber.describe("PR number that landed this tip's work."),
            commit: z.string().optional().describe("The commit on base it landed as (hex sha, 7+ chars)."),
          }),
        )
        .optional()
        .describe(
          "Superseded verdicts only: the merged PR(s) that landed this tip's work. `branch_gc`'s verified-pr pass checks them with the forge and lets the tip past the line-coverage guard when every uncovered file is explained.",
        ),
      reviewer: z.string().describe("Who reviewed, e.g. `claude-sonnet reviewer`."),
      operator: z
        .object({
          by: z.string().describe("Who approved deletion of this exact tip. Must differ from `reviewer`."),
          note: z.string().optional().describe("Why the operator approved despite the guard."),
        })
        .optional()
        .describe("Human operator approval: lets `includeReviewed` reclaim even when the line-coverage guard refuses. Stored with `recordedAt`."),
    },
    async input => {
      if (!recordBranchGcVerdict) {
        return {
          content: [
            {
              type: "text",
              text:
                "branch_gc_verdict is not enabled — the host must wire `recordBranchGcVerdict` in createGateway.",
            },
          ],
          isError: true,
        }
      }
      const resolved = await resolveWorktreeQueryRoot({
        repoRoot: input.repoRoot,
        workspaceSlug: input.workspaceSlug,
      })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      try {
        const { repoRoot: _r, workspaceSlug: _w, operator, ...verdict } = input
        // Operator approval is a different trust boundary from the review. A
        // session is identified here by the daemon-verified caller identity
        // (`?callerSessionId=` or a scoped mount's owner), never by a tool
        // argument, so an automated reviewer cannot self-certify the guard
        // override. The operator root MCP surface arrives with no caller and
        // may set it; `POST /branches/gc/verdict` refuses it (no identity).
        if (operator && effectiveCallerSessionId(callerScope, callerSessionId) !== undefined) {
          return {
            content: [
              {
                type: "text",
                text: "branch_gc_verdict failed: operator approval must be recorded through the operator surface, not by a session",
              },
            ],
            isError: true,
          }
        }
        // A reviewer names its review worktree; the verdict keys on the repo.
        const repoRoot = await ownerRepoOfReviewWorktree(resolved.repoRoot)
        const record = await recordBranchGcVerdict({ repoRoot, verdict: { ...verdict, ...(operator ? { operator } : {}) } })
        return { content: [{ type: "text", text: JSON.stringify({ recorded: true, record }) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `branch_gc_verdict failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "branch_gc_verdict_get",
    "Read the stored reviewer verdict (branch_gc_verdict) for one branch tip, " +
      "keyed by repo + tip sha. Returns `{ sha, found, missing, record }` — " +
      "`record` is null when no verdict exists for that exact sha. Read-only.",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo. Wins over `workspaceSlug`."),
      workspaceSlug: z.string().optional().describe("Workspace slug. The active workspace when omitted."),
      sha: z.string().describe("Full tip sha to look up."),
    },
    async input => {
      if (!readBranchGcVerdict) {
        return {
          content: [
            {
              type: "text",
              text: "branch_gc_verdict_get is not enabled — the host must wire `readBranchGcVerdict` in createGateway.",
            },
          ],
          isError: true,
        }
      }
      const resolved = await resolveWorktreeQueryRoot({ repoRoot: input.repoRoot, workspaceSlug: input.workspaceSlug })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      try {
        const repoRoot = await ownerRepoOfReviewWorktree(resolved.repoRoot)
        const record = await readBranchGcVerdict({ repoRoot, sha: input.sha })
        // `missing` is the plain-truthy mirror of `!found`, so a workflow
        // `branch` step's bare-ref `when` can test it directly.
        return {
          content: [
            { type: "text", text: JSON.stringify({ sha: input.sha, found: record !== null, missing: record === null, record }) },
          ],
        }
      } catch (err) {
        return {
          content: [{ type: "text", text: `branch_gc_verdict_get failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "branch_gc_restore",
    "Re-create refs a `branch_gc` apply deleted, from its restore log " +
      "(`restoreLog` of the apply, `~/.agentproto/branch-gc/<repo>/restore-*.json`) into " +
      "the repo named by `repoRoot`/`workspaceSlug`, which must be the log's own repo. " +
      "Commands are rebuilt from the log's validated fields, never run from it: " +
      "local refs with `git branch`, remote refs pushed back to their remote " +
      "(or, `localOnly`, as a local branch), orphan refs with update-ref. A ref " +
      "that exists at another sha is refused, never overwritten. By default the " +
      "operator approval of each restored tip's stored verdict is dropped, so the " +
      "next `includeReviewed` run re-judges it instead of deleting it again.",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo the log belongs to. Wins over `workspaceSlug`."),
      workspaceSlug: z.string().optional().describe("Workspace slug. The active workspace when both are omitted."),
      logPath: z.string().describe("Absolute path of the restore log."),
      shas: z.array(z.string()).optional().describe("Only these tips (full sha or a 7+ char prefix). Default every entry."),
      localOnly: mcpBool.optional().describe("Re-create remote-kind refs as local branches instead of pushing them back. Default false."),
      dryRun: mcpBool.optional().describe("Report what would be re-created; touch nothing. Default false."),
      keepApproval: mcpBool.optional().describe("Keep the operator approval on restored tips. Default false."),
    },
    async input => {
      if (!restoreBranchGc) {
        return {
          content: [{ type: "text", text: "branch_gc_restore is not enabled: the host must wire `restoreBranchGc` in createGateway." }],
          isError: true,
        }
      }
      const resolved = await resolveWorktreeQueryRoot({ repoRoot: input.repoRoot, workspaceSlug: input.workspaceSlug })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      try {
        const result = await restoreBranchGc({
          logPath: input.logPath,
          repoRoot: resolved.repoRoot,
          ...(input.shas?.length ? { shas: input.shas } : {}),
          ...(input.localOnly === true ? { localOnly: true } : {}),
          ...(input.dryRun === true ? { dryRun: true } : {}),
          ...(input.keepApproval === true ? { keepApproval: true } : {}),
        })
        return { content: [{ type: "text", text: JSON.stringify(result) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `branch_gc_restore failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "branch_gc_review_worktree",
    "Create or remove disposable DETACHED review worktrees for branch review " +
      "(the maintain workflow gives every reviewer its own, so nothing a " +
      "reviewer does can touch the live checkout). `add` checks out `sha` at " +
      "`path`; `remove` force-removes every path in `paths` (missing ones are " +
      "fine) and prunes. Every path must be a direct child of the review root " +
      "under the OS tmp dir — this tool can never remove the repo itself or a " +
      "human's worktree.",
    {
      repoRoot: z.string().optional().describe("Absolute path to the git repo. Wins over `workspaceSlug`."),
      workspaceSlug: z.string().optional().describe("Workspace slug. The active workspace when omitted."),
      action: z.enum(["add", "remove"]),
      path: z.string().optional().describe("`add`: where to create the worktree."),
      sha: z.string().optional().describe("`add`: the commit to check out (detached)."),
      paths: z.array(z.string()).optional().describe("`remove`: worktrees to remove."),
    },
    async input => {
      const resolved = await resolveWorktreeQueryRoot({ repoRoot: input.repoRoot, workspaceSlug: input.workspaceSlug })
      if (!resolved.ok) {
        return { content: [{ type: "text", text: JSON.stringify({ error: resolved.error }) }], isError: true }
      }
      try {
        if (input.action === "add") {
          if (!input.path || !input.sha) throw new Error("`add` needs `path` and `sha`")
          const out = await addReviewWorktree({ repoRoot: resolved.repoRoot, path: input.path, sha: input.sha })
          return { content: [{ type: "text", text: JSON.stringify(out) }] }
        }
        const out = await removeReviewWorktrees({ repoRoot: resolved.repoRoot, paths: input.paths ?? [] })
        return { content: [{ type: "text", text: JSON.stringify(out) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `branch_gc_review_worktree failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  // ── Terminal session tools ─────────────────────────────────────
  // Four tools that mirror the agent-session set but operate on raw
  // PTY sessions (real terminal, ANSI bytes, multi-subscriber). Use
  // these to drive interactive CLIs like `claude` in TUI mode, or
  // for one agent to orchestrate other shells. Read/write/exit
  // happen over the byte ring buffer; the WS at /sessions/:id/pty
  // is the streaming alternative.

  const ptyNotConfigured = (toolName: string): {
    content: Array<{ type: "text"; text: string }>
    isError: true
  } => ({
    content: [
      {
        type: "text",
        text:
          `${toolName}: PTY support not enabled — the daemon was started without ` +
          "a node-pty factory. Re-run `agentproto serve` from a build that ships " +
          "node-pty (the optional dep ships with @agentproto/cli).",
      },
    ],
    isError: true,
  })

  // A restart that failed: a coded failure goes out as the typed payload
  // (`error.code` + human `error.reason` + optional `error.action`, plus the
  // HTTP status it would have used); an uncoded one keeps today's plain
  // `session_restart: <message>` text, so nothing that only reads the message
  // changes its behaviour.
  const restartFailureResult = (
    err: unknown,
    sessionId: string,
  ): { content: Array<{ type: "text"; text: string }>; isError: true } => {
    const typed = sessionRestartErrorPayload(err)
    if (!typed) {
      return {
        content: [
          { type: "text", text: `session_restart: ${err instanceof Error ? err.message : String(err)}` },
        ],
        isError: true,
      }
    }
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ...typed,
            status: sessionRestartErrorStatus(err),
            ok: false,
            sessionId,
          }),
        },
      ],
      isError: true,
    }
  }

  // ── session_restart ──────────────────────────────────────────────
  // In-process equivalent of `agentproto sessions restart <id>` — the
  // CLI has to shape an HTTP body and POST it back to this same daemon
  // because it's a separate process; here we can go straight to the
  // registry + adapter resolver. Both sides share `decideRestartStrategy`
  // (resume-strategies.ts) so the two surfaces never diverge on which
  // resume path wins.
  server.tool(
    "session_restart",
    "Respawn a session that has exited or been killed, preferring conversation " +
      "continuity over a blank restart. Looks up the (possibly historical) " +
      "descriptor by id or name — same lookup as `session_list` — and picks " +
      "the same resume strategy `agentproto sessions restart` uses on the CLI: " +
      "ACP-level resume via the adapter's own session id for an agent-cli/ACP-" +
      "origin session (retried as a fresh spawn if the adapter rejects the id " +
      "with \"not found\" — typical when the prior session died before its " +
      "first turn); provider-native resume (spawns a PTY running the " +
      "provider's own resume command, e.g. `claude --resume <id>`) for a " +
      "session that was ITSELF already a raw PTY, or when `preferNativeTerminal` " +
      "explicitly opts an ACP-origin session in (its isolated config dir was " +
      "never TUI-onboarded, so defaulting there can strand the terminal on the " +
      "provider's first-run wizard with no one attached to answer it); else a " +
      "plain PTY re-run for raw terminal sessions with no adapter match. " +
      "Generic `command` sessions have no resume path and return an error. " +
      "Returns the NEW session's descriptor plus `resumedFrom` (the prior id) " +
      "and `resumeVia` (which path was used, empty string for a fresh respawn).",
    {
      ...sessionRefSchema(z),
      cols: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe(
          "PTY cols — only used when the restart resolves to a provider-native " +
            "or plain PTY resume. Default 80."
        ),
      rows: z
        .number()
        .int()
        .min(1)
        .max(200)
        .optional()
        .describe("PTY rows — same case as `cols`. Default 24."),
      // ── Restart-with-override axes (SPEC §4.3, step 6) — the single path
      //    for all four restart-only axes. Each optional; an omitted axis is
      //    carried forward from the prior session, an axis set here wins.
      model: z
        .string()
        .min(1)
        .optional()
        .describe("Override the model on restart (route-identity ref)."),
      effort: z
        .enum(["low", "medium", "high", "xhigh", "max", "ultracode"])
        .optional()
        .describe("Override the reasoning-effort level on restart."),
      access: z
        .object({
          profileRef: z
            .string()
            .min(1)
            .describe("Attach this NAMED auth profile (SPEC §1c). Rejected 400 " +
              "if it's not eligible for the resolved (adapter × route)."),
        })
        .optional()
        .describe("Switch the session's billing wallet to a named auth profile."),
      route: z
        .object({
          gateway: z.string().min(1).describe("Endpoint/gateway id (anthropic|moonshot|…)."),
          baseUrl: z.string().url().optional().describe("Explicit base URL for a custom gateway."),
        })
        .optional()
        .describe("Override the endpoint/gateway rail on restart (access is downstream)."),
      posture: z
        .union([
          z.enum(["default", "plan", "accept-edits", "bypass", "read-only"]),
          z.object({ harnessModeId: z.string().min(1) }),
        ])
        .optional()
        .describe("Override the posture (what the agent may DO) on restart."),
      contextProfile: z
        .string()
        .min(1)
        .optional()
        .describe("Override what enters context (full|lean|…) on restart."),
      harness: z
        .string()
        .min(1)
        .optional()
        .describe("Override the canonical harness slug on restart."),
      mode: z
        .string()
        .min(1)
        .optional()
        .describe("Legacy AIP-45 mode id override, forwarded verbatim to the driver at spawn."),
      mcpServers: mcpServerMountsOverrideSchema
        .optional()
        .describe(
          "FULL REPLACEMENT of the restarted session's MCP server mounts (same shape " +
            "as `agent_start.mcpServers`) — the list passed here is carried verbatim onto " +
            "the restarted session; the old list is NOT merged in. This is the only way to " +
            "change an HTTP-mounted server's config (e.g. a baked-in `?allowTools=` query " +
            "string) — a bare restart clones the original list unchanged. Pass `[]` to " +
            "restart with no mounts at all. A `http`/`sse` entry targeting this daemon's " +
            "own /mcp mount is re-stamped with the NEW session's id at apply time, so a " +
            "copied self-mount URL never resurrects a dead caller identity."
        ),
      preferNativeTerminal: z
        .boolean()
        .optional()
        .describe(
          "Explicit opt-in to provider-native terminal resume (e.g. `claude --resume <id>` " +
            "in a raw PTY) for a session that did NOT itself start as a PTY — an agent-cli/ACP " +
            "session's isolated config dir was never TUI-onboarded (no theme/trust state), so " +
            "the resumed terminal can otherwise block forever on the provider's first-run " +
            "wizard with no one attached to answer it. Default false: an ACP-origin session " +
            "always resumes at the ACP level instead. A session that WAS itself already a raw " +
            "PTY still prefers native resume regardless of this flag."
        ),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors agent_kill — a child orchestrator
      // may only restart sessions it (transitively) spawned. Full list
      // (includeArchived) so an archived ancestor doesn't sever the
      // parent→child graph collectSubtree's BFS walks.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_restart: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only restart sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }

      // ── drive gate (drive-gate.ts) - the same drive rule the other drive
      // tools enforce: another agent session (neither the target's owner, the
      // target itself, an ancestor, the operator, nor an `allowPromptFrom`
      // grantee) may not restart it, unless an explicit `session:control`
      // grant admits it. Runs after the scoped-orchestrator subtree gate so
      // orchestrator callers keep their stricter check.
      const restartCaller = effectiveCallerSessionId(callerScope, callerSessionId)
      const restartOwnerGate = checkDrive({
        registry,
        ...(opts.messagingGrants !== undefined ? { grants: opts.messagingGrants } : {}),
        callerSessionId: restartCaller,
        target: prev,
        tool: "session_restart",
      })
      if (!restartOwnerGate.ok) {
        return {
          content: [{ type: "text", text: `session_restart: ${restartOwnerGate.message}` }],
          isError: true,
        }
      }

      // ── Restart-with-override (step 6) ───────────────────────────
      // Fold the per-axis override inputs into the single overrides map — only
      // present fields. A restart carrying ANY override is a config change that
      // needs auth re-resolution + a fresh descriptor, so it routes through
      // `restartAgentSession` on the FORCED agent path (`forceAgentResume`),
      // bypassing the PTY-native `claude --resume` branch that can't re-resolve
      // billing or apply an axis. A plain restart (no overrides) falls through
      // to the strategy decision below, byte-identical to before.
      const overrides: RestartOverrides = {
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.access !== undefined ? { access: input.access } : {}),
        ...(input.route !== undefined ? { route: input.route } : {}),
        ...(input.posture !== undefined ? { posture: input.posture } : {}),
        ...(input.contextProfile !== undefined ? { contextProfile: input.contextProfile } : {}),
        ...(input.harness !== undefined ? { harness: input.harness } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.mcpServers !== undefined ? { mcpServers: input.mcpServers } : {}),
      }
      if (Object.keys(overrides).length > 0) {
        if (!prev.adapterSlug || !resolveAgentAdapter) {
          return restartFailureResult(
            new RestartOverrideError(
              "session_restart: restart-with-override only applies to agent-cli " +
                "sessions (a PTY/command session has no config axes to override).",
            ),
            prev.id,
          )
        }
        try {
          const restarted = await restartAgentSession(registry, resolveAgentAdapter, prev, {
            forceAgentResume: true,
            overrides,
            ...(listCatalogModels ? { listCatalogModels } : {}),
            ...(opts.resolveSandboxProvider ? { resolveSandboxProvider: opts.resolveSandboxProvider } : {}),
            ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
          })
          // Cron re-arm: same rule as the plain restart below: the old row
          // is retired, the conversation continues under the NEW id, so a
          // `prompt-session` cron job naming the old id is re-pointed.
          const rearmedCrons = opts.cronScheduler
            ? opts.cronScheduler.rearmSessionTarget(prev.id, restarted.desc.id)
            : []
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ...restarted.desc,
                    resumedFrom: restarted.resumedFrom,
                    resumeVia: restarted.resumeVia,
                    ...(restarted.resumeFallback ? { resumeFallback: true } : {}),
                    ...(restarted.handoff ? { handoff: restarted.handoff } : {}),
                    ...(rearmedCrons.length > 0 ? { rearmedCrons } : {}),
                  },
                  null,
                  2
                ),
              },
            ],
          }
        } catch (err) {
          return restartFailureResult(err, prev.id)
        }
      }

      // ── In-place restart (same-id revival) ────────────────────────
      // An ended-but-resumable agent-cli row first tries the registry's own
      // in-place resume (`triggerResume` — the primitive lazy resume-on-
      // prompt uses): the conversation comes back on the SAME id, no new
      // row, no continuedFrom/continuedTo chain. Only when that is
      //  ineligible (alive / PTY / command / archived / overrides / a
      // resume-capped row) or the resume doesn't take do we fall through
      // to today's strategy decision below, unchanged. `allowDeliberateEnd`
      // is true here: session_restart is an EXPLICIT operator action, so a
      // deliberate end (operator-completed / steward-*) may still be
      // revived in place — the never-revive guard protects the AUTOMATIC
      // path (the sentinel), not a human asking for this session back.
      const inPlace = await tryRestartInPlace(registry, prev, {
        allowDeliberateEnd: true,
      })
      if (inPlace) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...publicSessionDescriptor(inPlace),
                  resumedFrom: prev.id,
                  resumeVia: "in-place",
                  sameId: true,
                },
                null,
                2,
              ),
            },
          ],
        }
      }

      const augmented = await augmentWithFsResume(prev)
      const strategy = decideRestartStrategy(augmented, {
        preferNativeTerminal: input.preferNativeTerminal === true,
      })
      // Trace WHICH restart path was chosen and why — the branching in
      // `decideRestartStrategy` depends on state that can differ between two
      // restarts of the SAME lineage (whether the output sniffer or the fs
      // probe caught a resume id this time, whether the row is still an
      // agent-cli descriptor or has already degraded to a bare PTY from a
      // prior restart), so two consecutive restarts silently landing on
      // different strategies is expected, not a bug — this line is what
      // makes that legible in daemon.log instead of only inferable from argv.
      console.log(
        `[session_restart] ${prev.id} (kind=${prev.kind}, adapterSlug=${prev.adapterSlug ?? "-"}, ` +
          `pty=${prev.pty === true}, nativeTerminalResume=${prev.nativeTerminalResume === true}) -> ${strategy.kind}` +
          (strategy.kind === "pty-native" ? ` argv=${JSON.stringify(strategy.argv)}` : "") +
          (strategy.kind === "agent"
            ? ` resumeSessionId=${strategy.resumeSessionId ?? "none"}` +
              (strategy.resumeFallback ? " (capability-downgrade fallback, no id attempted)" : "")
            : "") +
          (strategy.kind === "unsupported" ? ` reason="${strategy.reason}"` : "")
      )

      if (strategy.kind === "unsupported") {
        // A refusal, not a crash: hand the client the strategy's own sentence
        // as BOTH the human reason and the detail, under a stable code.
        return restartFailureResult(
          new SessionRestartError("unsupported_strategy", strategy.reason, {
            status: 400,
            reason: strategy.reason,
          }),
          prev.id,
        )
      }

      // cwd resolution mirrors /sessions/agent + /sessions/terminal:
      // the prior descriptor's cwd is authoritative (it's how the
      // session was actually running); fall back to the daemon's own
      // cwd only for a legacy row that predates the field.
      let cwd = prev.cwd
      if (!cwd) {
        cwd = process.cwd()
        console.warn(
          `[session_restart] no cwd on prior descriptor ${prev.id} — falling back to daemon's cwd ${cwd}`
        )
      }

      try {
        if (strategy.kind === "pty-native" || strategy.kind === "pty-plain") {
          if (!ptyEnabled) return ptyNotConfigured("session_restart")
          let argv =
            strategy.kind === "pty-native"
              ? strategy.argv
              : Array.isArray(prev.argv) && prev.argv.length > 0
                ? [...prev.argv]
                : tokenizeCommand(prev.command)
          // Prefer resuming by ABSOLUTE transcript path over a bare
          // conversation id when the provider accepts one
          // (`claude --resume /abs/….jsonl`): the path form works from any
          // directory and doesn't depend on the provider re-deriving the
          // project-slug folder from the spawn cwd. Only when the isolated
          // file verifiably exists — otherwise keep the bare id, which may
          // still resolve via the threaded config-dir env below.
          if (strategy.kind === "pty-native" && prev.adapterSlug) {
            const probe = await probeNativeTranscript(augmented)
            if (probe?.exists) {
              const upgraded = RESUME_STRATEGIES[prev.adapterSlug]?.spawnArgs?.(probe.path)
              if (upgraded) {
                argv = upgraded
                console.log(
                  `[session_restart] ${prev.id} pty-native resume upgraded to absolute transcript path ${probe.path}`
                )
              }
            }
          }
          // Thread the adapter's isolated config dir into the resumed PTY's
          // env so the provider's own native resume looks in the SAME store
          // its transcript actually lives in (see
          // `ConversationStore.configDirEnvVar`'s doc) — this is the fix for
          // the "No conversation found" failure a `claude --resume <id>`
          // hits when it inherits the daemon's ambient (or no) config dir
          // instead of the session's isolated one. `pty-native`: `prev` is
          // still the agent-cli descriptor being restarted, so look up its
          // strategy fresh. `pty-plain`: `prev` is ALREADY a bare PTY row
          // (adapterSlug/adapterConfigDir gone by design), so replay
          // whatever env the earlier hop recorded — see `ptyResumeEnv`'s doc
          // on why that's the only way this survives more than one restart.
          const envVarName =
            strategy.kind === "pty-native" && prev.adapterSlug
              ? RESUME_STRATEGIES[prev.adapterSlug]?.configDirEnvVar
              : undefined
          const ptyEnv: Record<string, string> | undefined =
            strategy.kind === "pty-native"
              ? envVarName && augmented.adapterConfigDir
                ? { [envVarName]: augmented.adapterConfigDir }
                : // A pty-native restart of a row that is ITSELF a restarted
                  // PTY (conversation terminal): no adapterConfigDir, but the
                  // env the earlier hop recorded still names the isolated
                  // store — replay it rather than dropping to the global one.
                  prev.ptyResumeEnv
              : prev.ptyResumeEnv
          if (strategy.kind === "pty-native") {
            console.log(
              `[session_restart] ${prev.id} pty-native env: ` +
                (ptyEnv
                  ? `${Object.keys(ptyEnv).join(",")} threaded from adapterConfigDir`
                  : envVarName
                    ? "no adapterConfigDir on descriptor — resume may miss the isolated store"
                    : `adapter "${prev.adapterSlug}" declares no configDirEnvVar — resume uses the global store`)
            )
          }
          // Re-resolve billing-auth for a pty-native resume — same
          // money-safety resolver the "agent" branch uses (`resolveResumeAuth`,
          // session-restart-core.ts), never the daemon's own ambient env. A raw
          // `claude --resume` PTY inherits `process.env` wholesale
          // (sessions.ts's `spawnPty`), so without this it silently picks up
          // whatever conflicting credential (e.g. an ambient `ANTHROPIC_API_KEY`
          // set for some unrelated reason) happens to be in the daemon's own
          // environment instead of THIS session's own resolved auth — the exact
          // ambient-credential leak #824/#490 already closed for the ACP/agent
          // paths. Concretely: an ambient `ANTHROPIC_API_KEY` the session's
          // isolated config dir has never seen trips claude-code's own
          // "detected a custom API key" prompt, which blocks forever with no
          // one attached to answer it. `unsetEnv` scrubs that conflict;
          // `setEnv`/`credential` inject the session's OWN resolved credential.
          let authEnv: Record<string, string> | undefined
          let authUnsetEnv: string[] | undefined
          if (strategy.kind === "pty-native" && prev.adapterSlug && resolveAgentAdapter) {
            const resolvedAdapter = await resolveAgentAdapter(prev.adapterSlug)
            if (resolvedAdapter?.authDescriptor) {
              const { authSpec } = await resolveResumeAuth(prev, resolvedAdapter, {
                adapterSlug: prev.adapterSlug,
                ...(prev.model ? { model: prev.model } : {}),
                ...(prev.route ? { route: prev.route } : {}),
                ...(prev.accessProfile?.profileRef
                  ? { accessProfileRef: prev.accessProfile.profileRef }
                  : {}),
                prefix: "restart",
                ...(loadDefaultsConfig ? { loadDefaultsConfig } : {}),
                ...(listCatalogModels ? { listCatalogModels } : {}),
              })
              if (authSpec) {
                authUnsetEnv = authSpec.unsetEnv
                if (authSpec.credential !== undefined) {
                  authEnv = { [authSpec.setEnv]: authSpec.credential }
                }
              }
            }
          }
          const combinedPtyEnv: Record<string, string> | undefined =
            ptyEnv || authEnv ? { ...ptyEnv, ...authEnv } : undefined
          // Persist the resume lineage onto the STORED descriptor (not just
          // grafted onto this response's JSON, as it used to be) — see
          // `SessionDescriptor.resumedFrom`'s doc for why that matters.
          const desc = registry.spawnPty({
            argv,
            cwd,
            workspaceSlug: prev.workspaceSlug,
            cols: input.cols ?? 80,
            rows: input.rows ?? 24,
            ...(combinedPtyEnv ? { env: combinedPtyEnv } : {}),
            ...(authUnsetEnv && authUnsetEnv.length > 0 ? { unsetEnv: authUnsetEnv } : {}),
            // Carry the addressable handle across the restart: post-PR rows
            // never write `name`, so forwarding only `name` re-mints the slug
            // from label/conversationSlug/"terminal" and silently loses the
            // `--name dev-shell` handle. `getSlug` reads `slug ?? name`, so a
            // legacy named row is migrated onto the slug on restart.
            ...(getSlug(prev) ? { slug: getSlug(prev) } : {}),
            // `replaces` makes the new row take over the slug even while this
            // row is still alive (the PTY restart does not stop it): the plain
            // `slug` forward above is only the fallback when that is refused.
            replaces: prev.id,
            ...(prev.label ? { label: prev.label } : {}),
            // Lineage carry-forward (#session-visibility) — same reasoning as
            // the agent branch in session-restart-core.ts: a restart keeps the
            // logical session's origin/parent/depth rather than resetting it to
            // a bare root.
            ...(prev.origin ? { origin: prev.origin } : {}),
            ...(prev.parentSessionId ? { parentSessionId: prev.parentSessionId } : {}),
            ...(prev.depth !== undefined ? { depth: prev.depth } : {}),
            resumedFrom: prev.id,
            resumeVia: describeResumePath(augmented, {
              preferNativeTerminal: input.preferNativeTerminal === true,
            }),
          })
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(publicSessionDescriptor(desc)),
              },
            ],
          }
        }

        // strategy.kind === "agent" — decideRestartStrategy only returns
        // this when `adapterSlug` is set, but TS can't see across the
        // two objects, so re-check at runtime rather than casting.
        if (!prev.adapterSlug) {
          return {
            content: [
              {
                type: "text",
                text: "session_restart: internal error — agent resume strategy without adapterSlug",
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
                  "session_restart: agent_start is not enabled — the daemon was started " +
                  "without an adapter resolver.",
              },
            ],
            isError: true,
          }
        }
        // Honest decline diagnostics: the caller explicitly asked for a
        // native terminal but the decision still landed on ACP resume.
        // Name the ACTUAL blocker instead of letting the client blame "the
        // transcript could not be recovered" for every fallback — response-
        // only, never persisted. Absent entirely when the caller never
        // opted in (a plain restart's output shape is unchanged).
        let nativeResumeDecline:
          | {
              reason: "capability-missing" | "no-resume-id" | "transcript-not-found"
              probedDir?: string
            }
          | undefined
        if (
          input.preferNativeTerminal === true &&
          prev.adapterSlug &&
          RESUME_STRATEGIES[prev.adapterSlug]?.spawnArgs
        ) {
          if (prev.nativeTerminalResume !== true) {
            // Legacy/pre-capability row: the adapter never stamped
            // `nativeTerminalResume` on this descriptor, so the origin gate
            // was passed but the capability check wasn't.
            nativeResumeDecline = { reason: "capability-missing" }
          } else {
            // A probe result here means an id existed but its exact file
            // didn't (exact-bind never falls through to a sibling); no
            // probe at all means there was never an id to look up.
            const probe = await probeNativeTranscript(augmented)
            nativeResumeDecline = probe
              ? { reason: "transcript-not-found", probedDir: probe.dir }
              : { reason: "no-resume-id" }
          }
        }
        // Shared with the cron scheduler's `prompt-session` action —
        // see session-restart-core.ts. Overrides take the forced-agent path
        // handled earlier, so a restart reaching HERE never carries any.
        const restarted = await restartAgentSession(registry, resolveAgentAdapter, prev, {
          ...(opts.resolveSandboxProvider ? { resolveSandboxProvider: opts.resolveSandboxProvider } : {}),
          ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
        })
        // Cron re-arm: the restart retired `prev` and continued the same
        // conversation under `restarted.desc.id`, so a `prompt-session` cron
        // job naming the OLD id would fail its next tick. Its target moves
        // to the successor id (persisted with the job file).
        const rearmedCrons = opts.cronScheduler
          ? opts.cronScheduler.rearmSessionTarget(prev.id, restarted.desc.id)
          : []
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ...publicSessionDescriptor(restarted.desc),
                  resumedFrom: restarted.resumedFrom,
                  resumeVia: restarted.resumeVia,
                  ...(restarted.resumeFallback ? { resumeFallback: true } : {}),
                  ...(restarted.handoff ? { handoff: restarted.handoff } : {}),
                  ...(nativeResumeDecline ? { nativeResumeDecline } : {}),
                  ...(rearmedCrons.length > 0 ? { rearmedCrons } : {}),
                },
                null,
                2
              ),
            },
          ],
        }
      } catch (err) {
        return restartFailureResult(err, prev.id)
      }
    }
  )

  // ── session_archive / session_unarchive ─────────────────────────
  // Pure housekeeping over `SessionDescriptor.archived` — no daemon
  // consequence, unlike every other verb above. `archiveSession` carries
  // its own terminal-status guard (sessions.ts), so this handler's job is
  // just lookup + subtree scoping + translating the thrown error.
  server.tool(
    "session_archive",
    "Archive a terminal-status session (exited/killed/error) so it drops " +
      "out of `session_list`'s / `GET /sessions`'s default view — a " +
      "housekeeping flag, not a daemon action: the session's history and " +
      "transcript are untouched and stay fully readable (`session_usage`, " +
      "`agent_export`, or `session_list({ includeArchived: true })`). " +
      "Refuses a still-alive session (running/starting) — archiving one " +
      "would hide it from view while it keeps working unattended. Use " +
      "`session_unarchive` to restore visibility.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_restart — a scoped
      // orchestrator may only archive sessions it (transitively) spawned.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_archive: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only archive sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.archiveSession(prev.id)
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_archive: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_gc — bulk housekeeping over terminal sessions ─────
  server.tool(
    "session_gc",
    "Bulk garbage-collect TERMINAL-status sessions (exited/killed/error) so " +
      "the list stops accumulating dead rows. Default ARCHIVES them (reversible " +
      "— hidden from the default view, still readable + importable). `forget:true` " +
      "instead DROPS each descriptor to reclaim `~/.agentproto/sessions.json` " +
      "space; the harness native conversation on disk survives and stays " +
      "importable. NEVER touches a live (running/starting) session. " +
      "`olderThanDays` keeps anything more recent. A scoped orchestrator only " +
      "GCs its own subtree. `retention:true` instead runs the ON-DISK retention " +
      "pass: it DELETES terminal session dirs (~/.agentproto/sessions/<id>, " +
      "transcript included — irreversible) past their age — review lanes after " +
      "`reviewMaxAgeDays` (default: daemon.reviewSessionRetentionDays, 7), " +
      "every other session only when `maxAgeDays` (default: " +
      "daemon.sessionRetentionDays, off) is set. Never live, pinned, keepAlive, " +
      "or an ancestor of a live session. `adapterCaches:true` instead reclaims " +
      "the CACHE content of dead sessions' adapter-config dirs " +
      "(~/.agentproto/adapter-config/<id>: pnpm store, opencode snapshot/" +
      "tool-output/log) once the lineage is quiet for `maxAgeDays` (default: " +
      "daemon.adapterCacheRetentionDays, 1); what a resume reads is kept. " +
      "Pair with `dryRun:true` to preview; returns counts + ids. On a large " +
      "registry pass `wait:false` (or `waitMs`) to get a `jobId` back at once " +
      "and poll `session_gc_status` instead of holding the MCP call open.",
    {
      olderThanDays: z
        .number()
        .positive()
        .optional()
        .describe(
          "Only GC sessions whose end (or start) is older than this many days. " +
            "Omit to GC every terminal session."
        ),
      forget: z
        .boolean()
        .optional()
        .describe(
          "Drop the descriptor entirely (reclaim disk) instead of archiving. The " +
            "native conversation on disk is untouched. Default false = archive."
        ),
      retention: mcpBool
        .optional()
        .describe(
          "Run the on-disk retention pass instead of archive/forget: DELETE " +
            "terminal session dirs past their age threshold. Irreversible."
        ),
      adapterCaches: mcpBool
        .optional()
        .describe(
          "Reclaim dead sessions' adapter-config cache content (pnpm store, " +
            "opencode snapshot/tool-output/log) instead of archive/forget. " +
            "Resume data is kept."
        ),
      dryRun: mcpBool
        .optional()
        .describe(
          "With `retention:true` or `adapterCaches:true`: report what would be deleted, delete nothing."
        ),
      reviewMaxAgeDays: z
        .number()
        .optional()
        .describe(
          "With `retention:true`: age (days) after which a terminal review-lane " +
            "session dir is deleted. Default: daemon.reviewSessionRetentionDays (7). " +
            "0 disables the review rule."
        ),
      maxAgeDays: z
        .number()
        .optional()
        .describe(
          "With `retention:true`: age (days) after which ANY terminal session " +
            "dir is deleted. Default: daemon.sessionRetentionDays (off). 0 disables. " +
            "With `adapterCaches:true`: quiet days before a dead lineage's caches " +
            "go. Default: daemon.adapterCacheRetentionDays (1)."
        ),
      wait: mcpBool
        .optional()
        .describe(
          "Block until the gc finishes (default true). false => return " +
            "`{ jobId, status: \"running\", followUp }` at once; poll `session_gc_status`."
        ),
      waitMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Block at most this many milliseconds, then fall back to the background " +
            "(`{ jobId, status: \"running\" }`, poll `session_gc_status`). Only with the default `wait: true`."
        ),
    },
    async input => {
      const runGc = async (): Promise<SessionGcResult> => {
        // Yield first: `gcSessions` is synchronous, so without this a
        // `wait:false` caller would only get its jobId after the whole pass.
        await new Promise<void>(resolve => setImmediate(resolve))
        const onlyIds = callerScope
          ? collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
          : undefined
        if (input.adapterCaches) {
          return registry.pruneAdapterConfigCaches({
            ...(input.dryRun ? { dryRun: true } : {}),
            ...(input.maxAgeDays !== undefined ? { maxAgeDays: input.maxAgeDays } : {}),
            ...(onlyIds ? { onlyIds } : {}),
          })
        }
        if (input.retention) {
          return registry.pruneSessionDirs({
            ...(input.dryRun ? { dryRun: true } : {}),
            ...(input.reviewMaxAgeDays !== undefined ? { reviewMaxAgeDays: input.reviewMaxAgeDays } : {}),
            ...(input.maxAgeDays !== undefined ? { maxAgeDays: input.maxAgeDays } : {}),
            ...(onlyIds ? { onlyIds } : {}),
          })
        }
        return registry.gcSessions({
          ...(input.olderThanDays !== undefined ? { olderThanDays: input.olderThanDays } : {}),
          ...(input.forget ? { forget: true } : {}),
          ...(onlyIds ? { onlyIds } : {}),
        })
      }
      try {
        const { job, promise } = sessionGcJobs.start(runGc)
        if (input.wait === false) {
          return { content: [{ type: "text", text: JSON.stringify(sessionGcBackgroundView(job)) }] }
        }
        if (input.waitMs !== undefined && (await timedOutWaiting(promise, input.waitMs))) {
          return { content: [{ type: "text", text: JSON.stringify(sessionGcBackgroundView(job)) }] }
        }
        return { content: [{ type: "text", text: JSON.stringify(await promise) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `session_gc failed: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    }
  )

  server.tool(
    "session_gc_status",
    "Poll a session_gc run that went to the background (`wait: false`, or it " +
      "outlasted `waitMs`). While running: status, elapsed time and " +
      "`followUp.pollAfterMs`. When done: the same result `session_gc` returns " +
      "inline, also saved at `resultPath`. When failed: the error.",
    {
      jobId: z.string().describe("Job id returned by `session_gc` (`sgc_…`)."),
    },
    async input => backgroundStatusResult("session_gc", sessionGcJobs, input.jobId),
  )

  // ── session_wrapup_plan / session_wrapup_apply — session steward ─────
  // (FIX-9A part 4). All classification logic lives in `planSessionWrapup`
  // (session-wrapup.ts, pure, zero LLM calls) — this is just the transport
  // + the live-signal gathering the pure planner can't do itself (worktree
  // merge status, a transcript tail read, RSS). FIX-9B adds a judge agent
  // for the ambiguous `judge` class; nothing here ever calls one.

  const WRAPUP_STUCK_STARTING_MS = 10 * 60_000
  const wrapupCallerSessionId = callerSessionId ?? callerScope?.ownerSessionId

  const isWrapupCandidate = (d: SessionDescriptor): boolean =>
    d.kind === "agent-cli" && (d.status === "running" || d.status === "starting")

  const isStuckStarting = (d: SessionDescriptor, nowMs: number): boolean => {
    if (d.status !== "starting" || d.pid !== null) return false
    const tsStr = d.lastActivityAt ?? d.startedAt
    const ts = tsStr ? Date.parse(tsStr) : Number.NaN
    return Number.isFinite(ts) && nowMs - ts >= WRAPUP_STUCK_STARTING_MS
  }

  /** Gather everything `planSessionWrapup` needs but can't compute itself:
   *  worktree merge status (one `listWorktreeStatuses` call per distinct
   *  repo root, batched across every candidate in that repo), parent-ended,
   *  a pending tool call, the stuck-starting check, a transcript tail, and
   *  RSS (one `ps` call for every candidate with a pid, via `processTreeRss`
   *  — Part 1). Returns the full session universe (needed for parent-alive
   *  lookups) with `rssBytes` merged onto the candidates that have it. */
  const gatherWrapupInputs = async (
    nowMs: number,
    gatherScope: { onlyIds?: ReadonlySet<string> } = {},
  ): Promise<{ all: SessionDescriptor[]; sessionsForPlan: SessionDescriptor[]; signals: Map<string, SessionWrapupSignals> }> => {
    const all = registry.list({ includeArchived: true })
    const byId = new Map(all.map(d => [d.id, d]))
    // `onlyIds` (the apply path): gather live signals for just those
    // sessions — no `ps`, no transcript tails, no worktree lookups for
    // anyone else. `all` still carries the full universe, since the pure
    // planner needs it for parent lookups.
    const candidates = all.filter(d => isWrapupCandidate(d) && (!gatherScope.onlyIds || gatherScope.onlyIds.has(d.id)))

    const withPid = gatherScope.onlyIds ? [] : candidates.filter((d): d is SessionDescriptor & { pid: number } => typeof d.pid === "number")
    const rssByPid = withPid.length > 0 ? await processTreeRss(withPid.map(d => d.pid)) : new Map<number, number>()

    const prStateByWorktreePath = new Map<string, string | undefined>()
    if (listWorktreeStatuses) {
      const pathsByRepo = new Map<string, Set<string>>()
      for (const d of candidates) {
        const scope = sessionWorktreeScope(d)
        if (!scope) continue
        const set = pathsByRepo.get(scope.repoRoot) ?? new Set<string>()
        set.add(scope.worktreePath)
        pathsByRepo.set(scope.repoRoot, set)
      }
      // Repos are independent — look them up concurrently (each is a forge
      // round-trip), one call per repo however many sessions live in it.
      await Promise.all(
        [...pathsByRepo].map(async ([repoRoot, paths]) => {
          try {
            const views = await listWorktreeStatuses(repoRoot, { paths: [...paths] })
            for (const v of views) prStateByWorktreePath.set(v.path, v.pr?.state)
          } catch {
            // Best-effort signal only — a lister failure never blocks the plan.
          }
        }),
      )
    }

    const signals = new Map<string, SessionWrapupSignals>()
    const rssById = new Map<string, number>()
    for (const d of candidates) {
      const scope = sessionWorktreeScope(d)
      const worktreePrState = scope ? prStateByWorktreePath.get(scope.worktreePath) : undefined
      const worktreeMerged = worktreePrState === "merged"
      const worktreePrOpen = worktreePrState === "open"
      const parent = d.parentSessionId ? byId.get(d.parentSessionId) : undefined
      const parentEnded =
        d.parentSessionId !== undefined &&
        (parent === undefined || (parent.status !== "running" && parent.status !== "starting"))
      const pendingToolCall = (d.pendingBgTasks ?? 0) > 0 || (d.backgroundTasks?.length ?? 0) > 0
      const lastAssistantTail = d.eventsPath && !gatherScope.onlyIds
        ? trimOutcomeText(readLastAssistantTextSync(d.eventsPath), OUTCOME_SUMMARY_MAX, "tail")
        : undefined
      signals.set(d.id, {
        ...(worktreeMerged ? { worktreeMerged: true } : {}),
        ...(worktreePrOpen ? { worktreePrOpen: true } : {}),
        ...(parentEnded ? { parentEnded: true } : {}),
        ...(lastAssistantTail !== undefined ? { lastAssistantTail } : {}),
        ...(pendingToolCall ? { pendingToolCall: true } : {}),
        ...(isStuckStarting(d, nowMs) ? { stuckStarting: true } : {}),
      })
      if (typeof d.pid === "number") {
        const rss = rssByPid.get(d.pid)
        if (rss !== undefined) rssById.set(d.id, rss)
      }
    }

    const sessionsForPlan = all.map(d => (rssById.has(d.id) ? { ...d, rssBytes: rssById.get(d.id) } : d))
    return { all, sessionsForPlan, signals }
  }

  server.tool(
    "session_wrapup_plan",
    "DRY RUN, mutates nothing — classify every idle agent-cli session for " +
      "the session steward: `close` (safe to auto-close: idle past " +
      "`idleMinutes` AND the session's worktree merged or its parent already " +
      "ended, with no tool call pending, and not `keepAlive`), `stuck` " +
      "(stuck in `status:'starting'` with no pid for 10+ minutes — closing it " +
      "is free, it never ran), `judge` (idle-enough but ambiguous — no merge/" +
      "parent-ended signal, a pending tool call, or a `keepAlive` session " +
      "that would otherwise close, since `keepAlive` can only ever reach " +
      "`judge`, never `close`), or `keep` (not idle long enough yet, still " +
      "`status:'starting'` and not yet stuck, or busy/awaitingInput/awaitingPermission/archived/pinned/has busy " +
      "children/has a live parent/is the caller's own session — NEVER " +
      "eligible for `session_wrapup_apply`; omitted here unless " +
      "`includeKeep` is set). Also reports `rssBytes` (process-tree RSS) per " +
      "entry and summed per class in `totals`. Feed `close`/`stuck` ids " +
      "straight to `session_wrapup_apply`; `judge` ids need a judge's " +
      "verdict first (FIX-9B). Computing worktree merge status can take " +
      "minutes: this call waits up to 25 s (`waitMs`), then returns " +
      "`{ jobId, status: \"running\", followUp }` — poll " +
      "`session_wrapup_status` with that jobId.",
    {
      idleMinutes: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Idle threshold in minutes a `close` candidate must clear. Default 20."),
      includeKeep: mcpBool
        .optional()
        .describe(
          "Include `keep`-class entries too. Default false — `keep` rows are " +
            "never acted on, so they're omitted to keep the plan focused on " +
            "what the steward might actually do.",
        ),
      wait: mcpBool
        .optional()
        .describe(
          "false ⇒ return a jobId immediately; poll `session_wrapup_status`. " +
            "true ⇒ block until the plan is computed. Default: wait up to " +
            "`waitMs`, then fall back to background.",
        ),
      waitMs: mcpNumber
        .optional()
        .describe("Block at most this many milliseconds, then fall back to background. Default 25000."),
    },
    async input => {
      const computePlan = async (): Promise<SessionWrapupPlanResult> => {
        const nowMs = Date.now()
        const { all, sessionsForPlan, signals } = await gatherWrapupInputs(nowMs)
        const subtree = callerScope ? collectSubtree(callerScope.ownerSessionId, all) : undefined

        let entries = planSessionWrapup({
          sessions: sessionsForPlan,
          nowMs,
          ...(input.idleMinutes !== undefined ? { idleMinutes: input.idleMinutes } : {}),
          signals,
          ...(wrapupCallerSessionId ? { callerSessionId: wrapupCallerSessionId } : {}),
        })

        if (subtree) entries = entries.filter(e => subtree.has(e.sessionId))
        if (!input.includeKeep) entries = entries.filter(e => e.class !== "keep")

        const totals: Partial<Record<SessionWrapupClass, number>> = {}
        for (const e of entries) {
          if (e.rssBytes === undefined) continue
          totals[e.class] = (totals[e.class] ?? 0) + e.rssBytes
        }
        return { entries, totals }
      }

      const { job, promise } = sessionWrapupJobs.start(computePlan)
      if (input.wait === false) {
        return { content: [{ type: "text", text: JSON.stringify(sessionWrapupBackgroundView(job)) }] }
      }
      const waitMs = input.wait === true ? undefined : (input.waitMs ?? BACKGROUND_DEFAULT_WAIT_MS)
      if (waitMs !== undefined && (await timedOutWaiting(promise, waitMs))) {
        return { content: [{ type: "text", text: JSON.stringify(sessionWrapupBackgroundView(job)) }] }
      }
      try {
        return { content: [{ type: "text", text: JSON.stringify(await promise) }] }
      } catch (err) {
        return {
          content: [
            { type: "text", text: `session_wrapup_plan failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "session_wrapup_status",
    "Poll a session_wrapup_plan or session_wrapup_apply run that fell back to " +
      "the background (`wait: false`, or it outlasted `waitMs`). While running: status + " +
      "elapsed time and `followUp.pollAfterMs`. When done: `result` is the " +
      "same `{ entries, totals }` (plan) or `{ results }` (apply) the tool " +
      "returns inline. When failed: the error.",
    {
      jobId: z.string().describe("Job id returned by `session_wrapup_plan` (`swp_…`) or `session_wrapup_apply` (`swa_…`)."),
    },
    async input =>
      input.jobId.startsWith("swa_")
        ? backgroundStatusResult("session_wrapup_apply", sessionWrapupApplyJobs, input.jobId)
        : backgroundStatusResult("session_wrapup_plan", sessionWrapupJobs, input.jobId),
  )

  server.tool(
    "session_wrapup_apply",
    "Record a verdict on specific sessions — the mutating half of " +
      "`session_wrapup_plan`. Each id is RE-CLASSIFIED from scratch " +
      "immediately before acting (a plan computed moments earlier can be " +
      "stale) and is only acted on if it is STILL `close` or `stuck`. Pass " +
      "`judgedBy` (a judge session id) to also accept a `judge`-class id — " +
      "the judge's verdict is what makes it safe to act on. `keep`-class ids " +
      "are ALWAYS refused, no exception. `verdict: \"done\"` or " +
      "`\"abandoned\"` actually CLOSES the session (tagged " +
      "`endedReason:'steward-completed'`/`'steward-abandoned'`) and leaves it " +
      "resumable (same as the idle reaper) — this never deletes anything. " +
      "`verdict: \"blocked\"` or `\"needs-input\"` is NOT a completion: the " +
      "session is left running untouched and the verdict is recorded as a " +
      "flag (`SessionDescriptor.wrapupFlag`) instead — the per-id result's " +
      "`action` says `closed` vs `flagged`. Also refused (result `ok:false`, " +
      "`error:'refused_stale_or_busy'`) if the session is busy/awaitingInput/" +
      "awaitingPermission or has a background task outstanding at the moment " +
      "of the call, for either kind of action. A scoped orchestrator may only " +
      "act on its own subtree. Returns a per-id result. Only the requested " +
      "sessions are re-checked (never a full plan). If it outlasts 25 s " +
      "(`waitMs`) it returns `{ jobId, status: \"running\", followUp }` — " +
      "poll `session_wrapup_status`; the apply keeps running regardless.",
    {
      sessionIds: z
        .array(z.string().min(1))
        .min(1)
        .describe("Session ids or names, from `session_wrapup_plan`."),
      verdict: z
        .enum(["done", "abandoned", "partial", "failed", "blocked", "needs-input"])
        .describe(
          "What the session's work amounted to. \"done\"/\"abandoned\"/" +
            "\"partial\"/\"failed\" CLOSE the session (`endedReason:" +
            "'steward-completed'`/`'steward-abandoned'` — done only), the " +
            "verdict nuance kept on the outcome; \"blocked\"/\"needs-input\" " +
            "only FLAG it (`SessionDescriptor.wrapupFlag`) — the session " +
            "keeps running.",
        ),
      note: z.string().optional().describe("Free-text note recorded on the outcome or the flag."),
      judgedBy: z
        .string()
        .optional()
        .describe(
          "A judge session id. When set, the outcome's `source` is " +
            "`'judged'` and a `judge`-class session also becomes eligible " +
            "(not just `close`/`stuck`). The literal `'steward-rules'` is the " +
            "workflow's own rule verdict: it also makes a `judge`-class id " +
            "eligible but keeps `source:'declared'`. Omitted ⇒ `source:'declared'`, " +
            "`judgedBy:'steward-rules'`, and only `close`/`stuck` are eligible.",
        ),
      ...outcomeDetailShape,
      wait: mcpBool
        .optional()
        .describe(
          "false ⇒ return a jobId immediately; poll `session_wrapup_status`. " +
            "true ⇒ block until done. Default: wait up to `waitMs`, then " +
            "fall back to background (the apply keeps running).",
        ),
      waitMs: mcpNumber
        .optional()
        .describe("Block at most this many milliseconds, then fall back to background. Default 25000."),
    },
    async input => {
      const computeApply = async (): Promise<SessionWrapupApplyResult> => {
        const nowMs = Date.now()
        // Resolve the requested refs first (in-memory) so signal gathering
        // — the slow part, a forge lookup per worktree — is limited to
        // exactly these sessions, never a plan over the whole registry.
        const requestedIds = new Set<string>()
        for (const ref of input.sessionIds) {
          const desc = registry.findByIdOrName(ref)
          if (desc) requestedIds.add(desc.id)
        }
        const { all, sessionsForPlan, signals } = await gatherWrapupInputs(nowMs, { onlyIds: requestedIds })
        const subtree = callerScope ? collectSubtree(callerScope.ownerSessionId, all) : undefined

        const entries = planSessionWrapup({
          sessions: sessionsForPlan,
          nowMs,
          signals,
          ...(wrapupCallerSessionId ? { callerSessionId: wrapupCallerSessionId } : {}),
        })
        const entryById = new Map(entries.map(e => [e.sessionId, e]))

        // `judgedBy: "steward-rules"` is the workflow's own mechanical verdict
        // (its rule scan classifies a 0-token running session as `stuck`; the
        // daemon plans the same row as `judge`): it makes a `judge`-class id
        // eligible exactly like a judge session id does, but the outcome stays
        // `declared` — no judge ever decided it.
        const source: "judged" | "declared" =
          input.judgedBy && input.judgedBy !== STEWARD_RULES_JUDGE ? "judged" : "declared"
        const judgedBy = input.judgedBy ?? STEWARD_RULES_JUDGE

        const results = input.sessionIds.map(ref => {
          const desc = registry.findByIdOrName(ref)
          if (!desc) return { sessionId: ref, ok: false as const, error: "not_found" }
          if (subtree && !subtree.has(desc.id)) {
            return { sessionId: desc.id, ok: false as const, error: "orchestrator_session_out_of_scope" }
          }
          const entry = entryById.get(desc.id)
          if (!entry) return { sessionId: desc.id, ok: false as const, error: "not_a_candidate" }
          if (entry.class === "keep") {
            return { sessionId: desc.id, ok: false as const, class: entry.class, error: "keep_class_never_touched" }
          }
          if (entry.class === "judge" && !input.judgedBy) {
            return { sessionId: desc.id, ok: false as const, class: entry.class, error: "ambiguous_needs_judge" }
          }
          const action: "closed" | "flagged" =
            (input.verdict === "done" || input.verdict === "abandoned"
              ? "closed"
              : "flagged")
          const applied = registry.closeWithOutcome(desc.id, {
            verdict: input.verdict,
            ...(input.note !== undefined ? { note: input.note } : {}),
            judgedBy,
            source,
            ...pickOutcomeDetail(input),
          })
          return applied
            ? { sessionId: desc.id, ok: true as const, class: entry.class, action }
            : { sessionId: desc.id, ok: false as const, class: entry.class, error: "refused_stale_or_busy" }
        })
        return { results }
      }

      const { job, promise } = sessionWrapupApplyJobs.start(computeApply)
      if (input.wait === false) {
        return { content: [{ type: "text", text: JSON.stringify(sessionWrapupApplyBackgroundView(job)) }] }
      }
      const waitMs = input.wait === true ? undefined : (input.waitMs ?? BACKGROUND_DEFAULT_WAIT_MS)
      if (waitMs !== undefined && (await timedOutWaiting(promise, waitMs))) {
        return { content: [{ type: "text", text: JSON.stringify(sessionWrapupApplyBackgroundView(job)) }] }
      }
      try {
        return { content: [{ type: "text", text: JSON.stringify(await promise) }] }
      } catch (err) {
        return {
          content: [
            { type: "text", text: `session_wrapup_apply failed: ${err instanceof Error ? err.message : String(err)}` },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_mark_completed — steward combo verb ─────────────────────
  // Set a Level-2 outcome (verdict + summary + judgedBy) AND close in one
  // call — the "combo: set outcome + stop" composition over
  // `registry.closeWithOutcome`, same primitive `session_wrapup_apply`
  // drives, minus the plan/classifier gate: this is the DECLARED path, an
  // operator (or an agent with judgedBy) reaching a verdict directly.
  // `closeWithOutcome` carries its own guards: refuses anything that isn't a
  // live idle agent-cli row, and records blocked/needs-input as a non-closing
  // wrapupFlag — the same liveness contract every steward close obeys.
  // An ALREADY-terminal row is not refused: it goes to `registry.resolveOutcome`,
  // which records the same resolution WITHOUT reviving the row or touching
  // its real cause of death — that is how a sandbox session that died after
  // its work was fully pushed stops reading FAILED forever.
  server.tool(
    "session_mark_completed",
    "Mark a session as completed — records a Level-2 outcome with verdict:'done' " +
      "and tags it as steward-completed. Use when a human (or an agent's judge) " +
      "decides the session's work is done — the declared path: no wrapup " +
      "plan, no classification. Works on BOTH a live session (closed gracefully, " +
      "left lazy-resumable) and one that has ALREADY ended (the resolution is " +
      "recorded on its outcome — never revived, cause of death untouched — so " +
      "list/recap/UI stop showing it as failed). One call fuses what would " +
      "otherwise be `session_wrapup_apply` without a plan: the verdict (with an " +
      "optional summary + who judged it) is written onto the session's Level-2 " +
      "`SessionOutcome`. " +
      "`verdict:'partial'`/'failed'/'abandoned' close as not-completed " +
      "(`endedReason:'steward-abandoned'` on a live row; on an ended row they " +
      "only label the outcome); `'blocked'`/'needs-input' are NOT completions — " +
      "the session stays running and the verdict is recorded as a flag instead, " +
      "so they are refused on an already-terminal session. Refused " +
      "(result ok:false) when the session is missing, not agent-cli, " +
      "mid-turn/awaiting input/permission, or has a background task in flight.",
    {
      ...sessionRefSchema(z),
      verdict: z
        .enum(["done", "abandoned", "partial", "failed", "blocked", "needs-input"])
        .optional()
        .describe(
          "Default 'done'. 'done' closes as completed " +
            "(`endedReason:'steward-completed'`) or, on an already-ended session, " +
            "records the completion (relabelled `operator-completed` on the outcome, " +
            "the real cause of death kept); 'partial'/'failed'/'abandoned' close as " +
            "not-completed (steward-abandoned) with the verdict nuance kept on the " +
            "outcome; 'blocked'/'needs-input' flag instead — a running session only.",
        ),
      summary: z.string().optional().describe("Overrides the outcome's derived summary (trimmed to the same cap as the derived one)."),
      note: z.string().optional().describe("Free-text note explaining the verdict."),
      judgedBy: z
        .string()
        .optional()
        .describe(
          "A judge session id — sets the outcome's source to 'judged'. " +
            "Omitted ⇒ 'declared', judgedBy:'steward-rules'.",
        ),
      ...outcomeDetailShape,
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "not_found", sessionId: sessionRefQuery(input) }) }] }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(desc.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_mark_completed: session "${desc.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only mark sessions it (transitively) spawned.",
                  sessionId: desc.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const verdict = input.verdict ?? "done"
      const status = registry.get(desc.id)?.status ?? desc.status
      const live = status === "running" || status === "starting"
      // "blocked" / "needs-input" are flags on a session that KEEPS RUNNING —
      // a terminal row has no turn left to wait on, so there is nothing
      // honest to record. Refuse those as the distinct not-live error; every
      // other verdict is a resolution an operator may legitimately declare
      // about a session that already died.
      if (!live && (verdict === "blocked" || verdict === "needs-input")) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: "not_live", status, sessionId: desc.id }) }],
          isError: true,
        }
      }
      const source: "judged" | "declared" = input.judgedBy ? "judged" : "declared"
      const resolution = {
        verdict,
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        judgedBy: input.judgedBy ?? "steward-rules",
        source,
        ...pickOutcomeDetail(input, "user"),
      } satisfies Parameters<typeof registry.closeWithOutcome>[1]
      const applied = live ? registry.closeWithOutcome(desc.id, resolution) : registry.resolveOutcome(desc.id, resolution)
      const out = {
        ok: applied,
        sessionId: desc.id,
        verdict,
        action: verdict === "blocked" || verdict === "needs-input" ? "flagged" : live ? "closed" : "resolved",
        ...(!applied ? { error: live ? "refused_stale_or_busy" : "refused" } : {}),
      }
      return { content: [{ type: "text", text: JSON.stringify(applied ? { ...out, endedReason: registry.get(desc.id)?.endedReason } : out) }] }
    },
  )

  // ── session_evidence — read-only judge input (FIX-9B) ─────────────
  // The session-steward workflow's `evidence` step: one compact object per
  // `judge`-class session for its judge agent. Read-only, cheap, in-process
  // (a bounded transcript tail + at most one worktree lookup). Deliberately
  // separate from the wrapup tools — it classifies nothing and acts on
  // nothing.
  server.tool(
    "session_evidence",
    "READ-ONLY — a compact evidence object for ONE session, as fed to the " +
      "session-steward judge: label, cwd, adapter, status, keepAlive, " +
      "awaitingInput, busy, idle minutes, the last ~10 user/assistant turns " +
      "(trimmed to ~3 KB total, newest kept first), and — for a session in a " +
      "linked worktree — branch, dirty counts, ahead/behind and PR state/number. " +
      "Mutates nothing.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [{ type: "text", text: `session_evidence: no session "${sessionRefQuery(input)}"` }],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(desc.id)) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: "orchestrator_session_out_of_scope" }) }],
            isError: true,
          }
        }
      }
      const turns = desc.eventsPath ? readRecentTurnsSync(desc.eventsPath) : []
      const records = desc.eventsPath ? readRecentToolCallRecordsSync(desc.eventsPath) : []
      const times = desc.eventsPath ? readLastMessageTimesSync(desc.eventsPath) : {}
      const lastRecord = records.length > 0 ? records[records.length - 1] : undefined
      const lastToolCall = lastRecord
        ? {
            tool: lastRecord.tool ?? "unknown",
            ...(lastRecord.command ? { command: lastRecord.command } : {}),
            ...(lastRecord.ts ? { ts: lastRecord.ts } : {}),
            ...(lastRecord.isError ? { isError: true } : {}),
          }
        : undefined
      const liveChildren = registry
        .list({ includeArchived: false })
        .filter(s => s.parentSessionId === desc.id && (s.status === "running" || s.status === "starting")).length
      let worktree: WorktreeStatusView | undefined
      const scope = sessionWorktreeScope(desc)
      if (scope && listWorktreeStatuses) {
        try {
          const views = await listWorktreeStatuses(scope.repoRoot, { paths: [scope.worktreePath] })
          worktree = views[0]
        } catch {
          // Best-effort — evidence without the worktree view is still evidence.
        }
      }
      const prState = worktree?.pr?.state ?? null
      const evidence = buildSessionEvidence({
        desc,
        turns,
        ...(worktree ? { worktree } : {}),
        nowMs: Date.now(),
        ...(records.length > 0 ? { toolStats: summarizeToolCalls(records) } : {}),
        ...(lastToolCall ? { lastToolCall } : {}),
        liveChildren,
        ...(times.lastUserAt ? { lastUserAt: times.lastUserAt } : {}),
        ...(times.lastAgentAt ? { lastAgentAt: times.lastAgentAt } : {}),
        pullRequests: {
          opened: desc.openedPrs?.length ?? 0,
          merged: prState === "merged" ? 1 : 0,
          state: prState,
        },
      })
      return { content: [{ type: "text", text: JSON.stringify(evidence) }] }
    },
  )

  // ── session_judge_jev — Jev judge backend for the steward (FIX-9B) ──
  // One Jev (TypeSafe System One) `choice` call over the five wrap-up
  // verdicts, state = a `session_evidence` object. Never an MCP error: a
  // missing key or any Jev failure comes back as `ok:false` so the workflow
  // falls back to its agent judge. Acts on nothing.
  server.tool(
    "session_judge_jev",
    "Judge ONE idle session with Jev (TypeSafe System One): a calibrated " +
      "`choice` over done/abandoned/blocked/needs-input/active, with " +
      "probabilities. `evidence` is the session's `session_evidence` object. " +
      "The key is JEV_API_KEY from the daemon env (or the host secret " +
      "resolver). Returns `{ ok:true, verdict, confidence, probabilities, " +
      "model }` or `{ ok:false, error, noKey? }` — never an error result, " +
      "never a mutation.",
    {
      ...sessionRefSchema(z),
      evidence: z.record(z.string(), z.unknown()).describe("The `session_evidence` object, sent as Jev's `state`."),
      model: z.string().optional().describe("Jev model. Default `jev-latest`."),
    },
    async input => {
      const judgedSessionId = resolveSessionDesc(registry, input)?.id ?? sessionRefQuery(input)
      const jevCfg = await resolveJevConfig()
      const judgement = await judgeSessionWithJev({
        sessionId: judgedSessionId,
        evidence: input.evidence,
        apiKey: await resolveJevApiKey(),
        ...(input.model ? { model: input.model } : jevCfg.model ? { model: jevCfg.model } : {}),
        ...(jevCfg.baseUrl ? { baseUrl: jevCfg.baseUrl } : {}),
      })
      return { content: [{ type: "text", text: JSON.stringify(judgement) }] }
    },
  )

  server.tool(
    "session_unarchive",
    "Restore an archived session to `session_list`'s default view — the " +
      "inverse of `session_archive`. No status guard: archiving never " +
      "touches daemon state, so there is nothing to re-validate — any " +
      "archived session can be unarchived at any time.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_archive.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_unarchive: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only unarchive sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.unarchiveSession(prev.id)
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_unarchive: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_flag_status ───────────────────────────────────────────
  // The ONE external write path over `awaitingInput`/`awaitingQuestion` —
  // otherwise set only by the internal heuristic (`deriveHeuristicQuestion`
  // in sessions.ts) or a driver-reported `agent-prompt`, and cleared
  // automatically on the next prompt/turn start. Lets a human, another
  // agent, or the future session watchdog correct a missed real question or
  // clear a false positive. `flagAwaitingInput` carries its own liveness
  // guard (sessions.ts) — the inverse of `session_archive`'s terminal-only
  // one — so this handler's job is just lookup + subtree scoping +
  // cross-field validation + translating the thrown error.
  server.tool(
    "session_flag_status",
    "Manually correct a session's `awaitingInput`/`awaitingQuestion` " +
      "classification. This is the ONLY write path for that pair besides " +
      "the daemon's own internal heuristic (which guesses from the tail of " +
      "the transcript) and a driver-reported structured prompt — use this " +
      "when the heuristic missed a real question (set `awaitingInput:true`, " +
      "optionally attaching `question`) or flagged a false positive (set " +
      "`awaitingInput:false`, which also clears any attached " +
      "`awaitingQuestion` — a question can't outlive its awaiting-input " +
      "flag). `reason` is required — a short justification that rides on " +
      "the emitted `session:awaiting-input-flagged` event, visible via " +
      "`session_events_poll`, for audit. Only allowed on a LIVE session " +
      "(running/starting) — mirrors the inverse of `session_archive`'s " +
      "terminal-only guard: a terminal session has no turn left to be " +
      "awaiting anything. The override itself is NOT sticky — it's cleared " +
      "automatically like any other awaiting-input signal on the session's " +
      "next prompt/turn start.",
    {
      ...sessionRefSchema(z),
      awaitingInput: z
        .boolean()
        .describe(
          "New value for the session's awaiting-input classification — true " +
            "if it's actually blocked on a question/decision the heuristic " +
            "missed, false to clear a false positive."
        ),
      question: z
        .string()
        .min(1)
        .optional()
        .describe(
          "The question text to attach when `awaitingInput:true` — stored as " +
            '`awaitingQuestion` (`source:"structured"`). Only meaningful ' +
            "alongside `awaitingInput:true`; passing it with " +
            "`awaitingInput:false` is a validation error."
        ),
      reason: z
        .string()
        .min(1)
        .describe(
          "Required short justification for this override — audit/log only, " +
            "rides on the emitted `session:awaiting-input-flagged` event."
        ),
    },
    async input => {
      if (!input.awaitingInput && input.question !== undefined) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error:
                  "session_flag_status: `question` is only meaningful when " +
                  "`awaitingInput:true` (got `awaitingInput:false` with a " +
                  "`question` set).",
              }),
            },
          ],
          isError: true,
        }
      }
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_archive.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_flag_status: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only flag sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.flagAwaitingInput(prev.id, {
          awaitingInput: input.awaitingInput,
          ...(input.question !== undefined ? { question: input.question } : {}),
          reason: input.reason,
        })
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_flag_status: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_labels ──────────────────────────────────────────────
  // Narrow read: session ids in, `{id, label?, operatorLabel?, adapter?,
  // state?}` out. Exists so an app UI can list it in `ui.tools` instead of
  // `session_list`. See session-labels.ts; details: tool_help {name:"session_labels"}.
  server.tool(
    "session_labels",
    "Look up the display label of 1 to 100 sessions by id. Read-only, cheap, and " +
      "returns nothing but `{id, label?, operatorLabel?, adapter?, state?}` per id, " +
      "in input order (an unknown id gives `{id}` alone). Details: tool_help {name:\"session_labels\"}.",
    sessionLabelsInputShape,
    async input => {
      try {
        return { content: [{ type: "text", text: JSON.stringify(resolveSessionLabels(registry, input.ids)) }] }
      } catch (err) {
        if (!(err instanceof SessionLabelsInputError)) throw err
        return { content: [{ type: "text", text: JSON.stringify({ error: err.message }) }], isError: true }
      }
    }
  )

  // ── session_rename ──────────────────────────────────────────────
  // The headless twin of the VS Code rename UX + `PATCH /sessions/:id`.
  // Pure display state (the descriptor's `title`/`label`) — never touches the
  // live agent — so, like archive, it just resolves + scopes + delegates to
  // the registry, which trims/caps, persists, and emits `session:renamed`.
  server.tool(
    "session_rename",
    "Set or clear a session's user-facing name — the label the sessions tree, " +
      "transcript header, and tab show. `label` out-ranks `title` in that " +
      "display chain, so a user rename should write `label` (the default a UI " +
      "picks) to be sure it shows; `title` is the auto-derived first-sentence " +
      "fallback. For EACH of `title`/`label`: a non-empty string sets it " +
      "(trimmed + length-capped), an empty string clears it (reverting to the " +
      "derived title / a friendly `adapter · id` fallback), and omitting it " +
      "leaves that field untouched. Persists across daemon restarts. Does NOT " +
      "rename the adapter-native session or touch the running agent.",
    {
      ...sessionRefSchema(z),
      label: z
        .string()
        .optional()
        .describe(
          "New label (the winning display field). Empty string clears it. " +
            "Omit to leave the label untouched.",
        ),
      title: z
        .string()
        .optional()
        .describe(
          "New title (the auto-derived fallback slot). Empty string clears it, " +
            "reverting to the first-sentence derivation. Omit to leave it untouched.",
        ),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_archive — a scoped orchestrator
      // may only rename sessions it (transitively) spawned.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_rename: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only rename sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      if (input.title === undefined && input.label === undefined) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "nothing_to_rename",
                message: "session_rename: supply at least one of `title` or `label`.",
                ok: false,
                sessionId: prev.id,
              }),
            },
          ],
          isError: true,
        }
      }
      try {
        const desc = registry.renameSession(prev.id, {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.label !== undefined ? { label: input.label } : {}),
        })
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_rename: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_set_keepalive ───────────────────────────────────────
  // The headless twin of `agent_start`'s `keepAlive` spawn option — lets an
  // already-running session opt in/out of the idle-reaper exemption after
  // the fact (e.g. a supervisor that only realizes it needs to park once
  // it's already spawned). Modeled EXACTLY on session_rename: resolve +
  // subtree-scope + delegate to the registry, which flips the field and
  // persists.
  server.tool(
    "session_set_keepalive",
    "Set or clear a session's idle-reaper exemption. When `keepAlive` is " +
      "true, the idle-reaper (`isReapable`) never auto-retires this session " +
      "no matter how long it sits idle — for a supervisor that legitimately " +
      "parks waiting on a child or a scheduled wake, which otherwise looks " +
      "identical to a finished session. Set false to clear the exemption. " +
      "Persists across daemon restarts. Does NOT touch the running agent.",
    {
      ...sessionRefSchema(z),
      keepAlive: mcpBool.describe(
        "true to exempt this session from the idle-reaper, false to clear " +
          "the exemption.",
      ),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_rename — a scoped orchestrator
      // may only touch sessions it (transitively) spawned.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_set_keepalive: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only update sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.setKeepAlive(prev.id, input.keepAlive)
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_set_keepalive: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_role_refresh ──────────────────────────────────────────
  // AIP-42 hot role refresh — the generic version of the ad-hoc "re-read
  // AGENT.md and push a replace-your-role notice" mechanism an app like
  // Orchestrator used to hand-roll for its own personas. Only works for a
  // session spawned with `agentId`/`agentPath` (carries
  // `meta.agentManifestPath`); modeled on session_set_keepalive: resolve +
  // subtree-scope + delegate to the registry, which does the reload/diff/
  // push. Changed role text is STEERED into the live session; a changed
  // tool list is only reported — restarting is the caller's call, never
  // automatic.
  server.tool(
    "session_role_refresh",
    "Re-read a manifest-spawned session's AGENT.md and apply what changed, " +
      "without a restart. AIP-42 agents are rendered ONCE at spawn — editing " +
      "a live session's AGENT.md otherwise has no effect on it at all. This " +
      "diffs a fresh render against the fingerprint recorded at spawn (or " +
      "the last refresh): a changed ROLE (body/persona/boundaries/traits " +
      "text) is pushed into the live session as a steer notice telling it " +
      "to adopt the new text without replying to the user about it — " +
      "`roleChanged` reports whether that happened. A changed `tools` list " +
      "is only REPORTED (`toolsChanged: true`) and never applied: stdio MCP " +
      "servers are fixed at spawn, so a tools change needs an actual " +
      "`session_restart` to take effect. Pass `dryRun: true` to see what " +
      "would change without pushing anything. Fails with " +
      "`not_manifest_spawned` for a session that wasn't spawned with " +
      "`agentId`/`agentPath`. Pass `operatorDigest` (the current digest of " +
      "the session's AIP-46 operator, from the host that composes the agent) " +
      "to also get `operatorStale`: true when it differs from the digest " +
      "recorded at spawn. The daemon has no operator resolver, so it never " +
      "computes that digest itself.",
    {
      ...sessionRefSchema(z),
      dryRun: mcpBool
        .optional()
        .describe("true to compute the diff without pushing a notice or updating the recorded fingerprint."),
      operatorDigest: z
        .string()
        .min(1)
        .optional()
        .describe("Current digest of this session's operator; adds `operatorStale` to the answer."),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_set_keepalive — a scoped
      // orchestrator may only touch sessions it (transitively) spawned.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_role_refresh: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only refresh sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const outcome = await registry.refreshAgentRole(prev.id, {
        ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
      })
      const operatorStale = operatorDigestStale(prev.operatorDigest, input.operatorDigest)
      const operatorReport =
        prev.operator !== undefined
          ? {
              operator: prev.operator,
              ...(prev.operatorDigest !== undefined ? { recordedOperatorDigest: prev.operatorDigest } : {}),
              ...(input.operatorDigest !== undefined ? { currentOperatorDigest: input.operatorDigest } : {}),
              ...(operatorStale !== undefined ? { operatorStale } : {}),
            }
          : {}
      return {
        content: [{ type: "text", text: JSON.stringify({ sessionId: prev.id, ...outcome, ...operatorReport }) }],
      }
    }
  )

  // ── session_role_watch ──────────────────────────────────────────
  // Opt-in, event-driven companion to session_role_refresh: watches the
  // manifest file (fs.watch, debounced — never polls) and refreshes
  // automatically on every change. Off by default — a session is only
  // watched after this is called explicitly.
  server.tool(
    "session_role_watch",
    "Start or stop an automatic `session_role_refresh` on every change to a " +
      "manifest-spawned session's AGENT.md file. Event-driven (a filesystem " +
      "watch, debounced ~400ms), not a poll. `enabled: true` starts it " +
      "(replacing any existing watch for this session); `false` stops it. " +
      "Off by default and in-memory only — a daemon restart drops the " +
      "watch; call this again after a restart if you still want it. " +
      "Returns false for a session with no `meta.agentManifestPath` " +
      "(not manifest-spawned) or an unknown session.",
    {
      ...sessionRefSchema(z),
      enabled: mcpBool.describe("true to start watching, false to stop."),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_role_watch: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only watch sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const started = registry.setAgentRoleWatch(prev.id, input.enabled)
        return {
          content: [{ type: "text", text: JSON.stringify({ sessionId: prev.id, watching: started }) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_role_watch: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_set_pinned ──────────────────────────────────────────
  // A quiet favorite flag — sorts a session to the top of the CLI table / VS
  // Code webview list, and exempts it from the idle reaper.
  // Modeled EXACTLY on session_set_keepalive (itself modeled on
  // session_rename): resolve + subtree-scope + delegate to the registry,
  // which flips the field and persists. Deliberately does NOT touch
  // keepAlive or any notification path — see `SessionDescriptor.pinned`'s doc.
  server.tool(
    "session_set_pinned",
    "Set or clear a session's list-visibility pin. When `pinned` is true, " +
      "the session sorts to the top of `agentproto sessions` and the VS Code " +
      "sessions webview's dedicated Pinned group. Set false to clear it. " +
      "Persists across daemon restarts. A pinned session is never stopped " +
      "by the idle reaper (pinned means never stopped); it does not set " +
      "keepAlive, emit any notification, or touch the running agent.",
    {
      ...sessionRefSchema(z),
      pinned: mcpBool.describe(
        "true to pin this session to the top of the list, false to unpin it.",
      ),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }),
            },
          ],
          isError: true,
        }
      }
      // Subtree scoping (WP4): mirrors session_rename / session_set_keepalive
      // — a scoped orchestrator may only touch sessions it (transitively)
      // spawned.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_set_pinned: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only update sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: prev.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.setPinned(prev.id, input.pinned)
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_set_pinned: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  // ── session_reorder_pinned ─────────────────────────────────────────
  // Manually reorder the pinned group — the MCP twin of `POST
  // /sessions/pinned/order`. Modeled on session_set_pinned: resolve each id,
  // subtree-scope ALL of them, then delegate to the registry, which assigns
  // positions 0..n-1 in the given order, persists, and emits
  // `session:pinned-reordered`. Pure ordering state — never touches the
  // live agent or keepAlive.
  server.tool(
    "session_reorder_pinned",
    "Manually reorder pinned sessions. `ids` is the desired order — each " +
      "listed session is assigned its position (0..n-1) in that order; every " +
      "other pinned session keeps its relative order and follows. Every id " +
      "must exist and be pinned. Persists across daemon restarts. Pure " +
      "sort/display state — does NOT touch the running agent, keepAlive, " +
      "or the idle-reaper.",
    {
      ids: z
        .array(z.string().min(1))
        .min(1)
        .describe("Session ids in the desired pinned order — from `session_list`."),
    },
    async input => {
      const resolved = input.ids.map(idOrName => registry.findByIdOrName(idOrName))
      for (let i = 0; i < input.ids.length; i++) {
        if (!resolved[i]) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: `no session "${input.ids[i]}" found` }),
              },
            ],
            isError: true,
          }
        }
      }
      const descs = resolved as SessionDescriptor[]
      // Subtree scoping (WP4): a scoped orchestrator may only reorder when
      // ALL the listed sessions are in its (transitive) subtree.
      if (callerScope) {
        const subtree = collectSubtree(
          callerScope.ownerSessionId,
          registry.list({ includeArchived: true }),
        )
        const outOfScope = descs.find(desc => !subtree.has(desc.id))
        if (outOfScope) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_reorder_pinned: session "${outOfScope.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only reorder sessions it (transitively) spawned.",
                  ok: false,
                  sessionId: outOfScope.id,
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const reordered = registry.reorderPinned(descs.map(desc => desc.id))
        return {
          content: [{ type: "text", text: JSON.stringify(reordered.map(publicSessionDescriptor)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `session_reorder_pinned: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  server.tool(
    "session_artifact_add",
    "Materialize a durable artifact (document, image, pdf, html, presentation, " +
      "site, or generic file) into this session's artifact store — the thing " +
      "that shows as an inline card in the conversation and lists in the " +
      "session's 'Artifacts' section, kept across restarts (unlike a plain " +
      "chat attachment). Pass EITHER `bytes` (base64, for content the agent " +
      "produced in-memory) OR `sourcePath` (an absolute path to an existing " +
      "file, or a directory for a `kind: \"site\"` — e.g. a canvakit export). " +
      "Re-adding the same `key` with different content records a new version; " +
      "re-adding identical bytes is a no-op (content-addressed dedup).",
    {
      ...sessionRefSchema(z),
      key: z
        .string()
        .optional()
        .describe(
          "Stable id to version under. Omit to derive one from `name`, else the " +
            "content hash — pass an explicit key when you intend to re-add a " +
            "later version of the same artifact.",
        ),
      kind: z
        .enum(["image", "document", "pdf", "html", "presentation", "site", "file"])
        .optional()
        .describe("Defaults to an inference from `mimeType`/`name`/`sourcePath`."),
      label: z.string().optional().describe("Display label for the inline card / Artifacts section."),
      sourceRef: z
        .string()
        .optional()
        .describe("Free-form provenance, e.g. 'workflow-run:<runId>/<key>' or 'canvakit:<exportPath>'."),
      bytes: z.string().optional().describe("Inline content, base64-encoded. Mutually exclusive with `sourcePath`."),
      name: z.string().optional().describe("Display name — also the default `key`/extension source."),
      mimeType: z.string().optional().describe("Content type, when known."),
      sourcePath: z
        .string()
        .optional()
        .describe(
          "Absolute path to an existing file or directory to copy in. A directory " +
            "implies `kind: \"site\"` unless overridden. Mutually exclusive with `bytes`.",
        ),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) }],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_artifact_add: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only touch sessions it (transitively) spawned.",
                }),
              },
            ],
            isError: true,
          }
        }
      }
      try {
        const record = registry.addSessionArtifact(prev.id, {
          ...(input.key ? { key: input.key } : {}),
          ...(input.kind ? { kind: input.kind } : {}),
          ...(input.label ? { label: input.label } : {}),
          createdBy: "agent",
          ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
          ...(input.bytes ? { bytes: input.bytes } : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          ...(input.sourcePath ? { sourcePath: input.sourcePath } : {}),
        })
        return { content: [{ type: "text", text: JSON.stringify(record) }] }
      } catch (err) {
        return {
          content: [{ type: "text", text: `session_artifact_add: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "session_artifact_list",
    "List every artifact in this session's store — each key's current label/" +
      "kind/pin plus its full version history. Empty array for a session with " +
      "none yet.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) }],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_artifact_list: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only touch sessions it (transitively) spawned.",
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const records = registry.listSessionArtifacts(prev.id)
      return { content: [{ type: "text", text: JSON.stringify({ artifacts: records }) }] }
    },
  )

  server.tool(
    "session_artifact_get",
    "Fetch one artifact version's metadata plus its bounded file content — " +
      "capped, a larger file still resolves (`truncated: true`) with its " +
      "first bytes. A `kind: \"site\"` version returns metadata only (no " +
      "`content`); browse it via `GET /sessions/:id/artifacts/:key/raw/...` " +
      "instead.",
    {
      ...sessionRefSchema(z),
      key: z.string().min(1).describe("Artifact key, from `session_artifact_list`."),
      version: z.number().int().positive().optional().describe("Defaults to the latest version."),
      maxBytes: z.number().int().positive().optional().describe("Content cap in bytes. Defaults to 512 KiB."),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) }],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_artifact_get: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only touch sessions it (transitively) spawned.",
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const result = registry.getSessionArtifact(prev.id, input.key, {
        ...(input.version !== undefined ? { version: input.version } : {}),
        ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      })
      if (!result) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no artifact "${input.key}" found` }) }],
          isError: true,
        }
      }
      const isText =
        result.version.contentType?.startsWith("text/") ||
        result.version.contentType === "application/json" ||
        result.version.contentType === "text/html"
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              record: result.record,
              version: result.version,
              truncated: result.truncated,
              ...(result.content
                ? isText
                  ? { text: result.content.toString("utf8") }
                  : { base64: result.content.toString("base64") }
                : {}),
            }),
          },
        ],
      }
    },
  )

  server.tool(
    "session_artifact_pin",
    "Set or clear an artifact's pin — a pinned artifact surfaces in the " +
      "session's derived outcome (the ended block) as a `type: \"file\"` ref, " +
      "in addition to always listing in `session_artifact_list`.",
    {
      ...sessionRefSchema(z),
      key: z.string().min(1).describe("Artifact key, from `session_artifact_list`."),
      pinned: mcpBool.describe("true to pin, false to unpin."),
    },
    async input => {
      const prev = resolveSessionDesc(registry, input)
      if (!prev) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no session "${sessionRefQuery(input)}" found` }) }],
          isError: true,
        }
      }
      if (callerScope) {
        const subtree = collectSubtree(callerScope.ownerSessionId, registry.list({ includeArchived: true }))
        if (!subtree.has(prev.id)) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "orchestrator_session_out_of_scope",
                  message:
                    `session_artifact_pin: session "${prev.id}" is not in your subtree — ` +
                    "a scoped orchestrator can only touch sessions it (transitively) spawned.",
                }),
              },
            ],
            isError: true,
          }
        }
      }
      const record = registry.setArtifactPinned(prev.id, input.key, input.pinned)
      if (!record) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: `no artifact "${input.key}" found` }) }],
          isError: true,
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(record) }] }
    },
  )

  server.tool(
    "terminal_start",
    "Spawn a process under a real PTY (node-pty) on the host. Bytes (including " +
      "ANSI escapes, alt-screen sequences) flow through the daemon's byte ring " +
      "buffer; subscribers attach via the WS at /sessions/:id/pty. Use for " +
      "interactive TUIs (claude, vim, htop) or to orchestrate shells from another " +
      "agent. A provider TUI (claude, codex, opencode, hermes, …) can also receive message_send: the message is typed into the PTY as keyboard input once the TUI is idle, so it can collide with a prompt a person is composing in an attached window. Plain shells are never addressable. Returns the session descriptor.",
    {
      argv: z
        .array(z.string())
        .min(1)
        .describe(
          "Argv array. First element is the binary, rest are arguments. " +
            "e.g. ['claude'] or ['bash', '-l']."
        ),
      workspaceSlug: z
        .string()
        .optional()
        .describe(
          "Workspace slug from `agentproto workspace list`. Resolves cwd. Omit " +
            "to use `cwd` explicitly or the active workspace."
        ),
      cwd: z
        .string()
        .optional()
        .describe("Absolute cwd. Wins over workspaceSlug when both set."),
      cols: z.number().int().min(1).max(500).optional().describe("Initial cols. Default 80."),
      rows: z.number().int().min(1).max(200).optional().describe("Initial rows. Default 24."),
      name: z
        .string()
        .optional()
        .describe(
          "User-friendly slug. Becomes an alias for the session id in " +
            "subsequent tool calls (read/write/kill accept either)."
        ),
      label: z
        .string()
        .optional()
        .describe(
          "Free-text label surfaced in agent_sessions_list and the UI."
        ),
      accessProfile: z
        .string()
        .optional()
        .describe(
          "Named auth profile (e.g. 'claude-team') this provider TUI bills " +
            "instead of the daemon's ambient login. Only for a recognised harness " +
            "argv (claude, codex, opencode, …); refused when it cannot be resolved."
        ),
    },
    async input => {
      if (!ptyEnabled) return ptyNotConfigured("terminal_start")
      // ── terminal gate (same allowlist as command_execute) ─────────
      // `command_execute` refuses anything outside the workspace
      // allowlist; without this check `terminal_start` spawns arbitrary
      // argv under a PTY and the gate is decorative — anyone refused by
      // one tool just uses the other. Resolve the mode per workspace:
      //   "allowlist" (shipped default) — argv[0] must pass the SAME
      //     allowlist check `command_execute` applies;
      //   "all" — no check (a deliberate operator decision);
      //   "off" — refused outright. NOTE: off means the door is CLOSED,
      //     not that the gate is disabled.
      const gateMode = await loadTerminalGateMode(workspace)
      if (gateMode === "off") {
        return {
          content: [
            {
              type: "text",
              text:
                "terminal_start is disabled for this workspace by its " +
                'terminal gate ("terminalGate": "off"). To re-enable ' +
                'terminals, set "terminalGate": "allowlist" or "all" in ' +
                `${join(workspace, ALLOWLIST_REL)}.`,
            },
          ],
          isError: true,
        }
      }
      if (gateMode === "allowlist") {
        const allowlistEntries = await loadAllowlistEntries(workspace)
        // noUncheckedIndexedAccess: argv is min(1)-validated, but fall back
        // to "" (which matches no entry) rather than failing open.
        const baseName = basename(input.argv[0] ?? "")
        if (!isCommandAllowed(allowlistEntries, baseName, input.argv.slice(1))) {
          const allowedBasenames =
            [...new Set(allowlistEntries.map(e => e.command))].sort().join(", ") ||
            "(empty)"
          return {
            content: [
              {
                type: "text",
                text:
                  `terminal_start: command '${baseName}' is not in the ` +
                  `allowlist (the same one command_execute is gated by). ` +
                  `Add it to ${join(workspace, ALLOWLIST_REL)} under ` +
                  `"commands": [...]. Currently allowed: ${allowedBasenames}. ` +
                  `To run any command from terminals in this workspace, set ` +
                  `"terminalGate": "all" in that file, or globally set the ` +
                  `${TERMINAL_GATE_ENV}=all environment variable.`,
              },
            ],
            isError: true,
          }
        }
      }
      let cwd = input.cwd
      let resolvedSlug = input.workspaceSlug ?? "default"
      if (!cwd) {
        try {
          const config = await loadWorkspacesConfig()
          const ws = input.workspaceSlug
            ? findWorkspace(config, input.workspaceSlug)
            : getActiveWorkspace(config)
          if (ws) {
            cwd = ws.path
            resolvedSlug = ws.slug
          }
        } catch {
          // fall through to error
        }
      } else if (!input.workspaceSlug) {
        // cwd given but no explicit slug — reverse-map it, exactly as
        // spawnAgentSession does (session-spawn.ts). Without this the session
        // lands in "default" even when its cwd sits inside a registered
        // workspace, so it can never be grouped or filtered by project.
        try {
          const config = await loadWorkspacesConfig()
          const ws = findWorkspaceByPath(config, cwd)
          if (ws) resolvedSlug = ws.slug
        } catch {
          // no registry readable — keep "default"
        }
      }
      if (!cwd) {
        return {
          content: [
            {
              type: "text",
              text:
                "terminal_start: no cwd resolvable. Pass `cwd` explicitly " +
                "or `workspaceSlug` matching `agentproto workspace list`.",
            },
          ],
          isError: true,
        }
      }
      let access: Awaited<ReturnType<typeof resolveTerminalAccess>> | undefined
      if (input.accessProfile) {
        if (!resolveAgentAdapter) {
          return {
            content: [{ type: "text", text: "terminal_start: accessProfile needs an adapter resolver; none is configured." }],
            isError: true,
          }
        }
        access = await resolveTerminalAccess({
          argv: input.argv,
          profileRef: input.accessProfile,
          resolveAgentAdapter,
        })
        if (!access.ok) {
          return {
            content: [{ type: "text", text: `terminal_start: ${access.message}` }],
            isError: true,
          }
        }
      }
      try {
        const desc = registry.spawnPty({
          argv: input.argv,
          cwd,
          workspaceSlug: resolvedSlug,
          cols: input.cols ?? 80,
          rows: input.rows ?? 24,
          ...(access?.ok
            ? { env: access.env, unsetEnv: access.unsetEnv, accessProfile: access.echo }
            : {}),
          ...(input.name ? { name: input.name } : {}),
          ...(input.label ? { label: input.label } : {}),
          // Parent attribution + depth (orchestrator WP4) — same rule as
          // `agent_start` (session-spawn.ts): a spawn through a scoped
          // sub-gateway is attributed to the owning orchestrator so
          // `session_tree` shows the PTY as its child. Depth caps and
          // child quotas stay agent_start-only for now.
          ...(callerScope?.ownerSessionId
            ? {
                parentSessionId: callerScope.ownerSessionId,
                depth: callerScope.depth + 1,
              }
            : {}),
        })
        return {
          content: [{ type: "text", text: JSON.stringify(publicSessionDescriptor(desc)) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `terminal_start: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        }
      }
    }
  )

  server.tool(
    "terminal_input",
    "Send keystrokes to a PTY session's stdin. `text`/`b64` are CONTENT written " +
      "verbatim (a `\\n` inside `text` is a real line break in the composer). " +
      "`enter: true` presses Enter as an ISOLATED keystroke: the content is " +
      "written first, then a lone carriage return (\\r) is written in a SECOND, " +
      "separate write. This matters for TUIs that do paste-detection (Claude " +
      "Code in bracketed-paste mode): a text block ending in CR arrives as a " +
      "multi-line PASTE (the CR becomes a newline, no submit), whereas a CR " +
      "arriving on its own is seen as the Enter key → reliable submit. Use " +
      "`b64` to send exact control bytes (CR, arrows, Esc, Ctrl-*) that JSON " +
      "can't carry cleanly.",
    {
      ...sessionRefSchema(z),
      text: z
        .string()
        .optional()
        .describe(
          "Content to write. Sent as-is to the PTY's stdin; a `\\n` here is a " +
            "real line break (not a submit)."
        ),
      enter: z
        .boolean()
        .optional()
        .describe(
          "Press Enter as an isolated keystroke: writes a lone carriage " +
            "return (\\r) in a separate write AFTER any content, so paste-" +
            "detecting TUIs (e.g. Claude Code) submit reliably instead of " +
            "treating the trailing CR as a pasted newline."
        ),
      b64: z
        .string()
        .optional()
        .describe(
          "Base64-encoded exact bytes to send instead of/around `text` (for " +
            "control keys: CR, arrows, Esc, Ctrl-*). Decoded as latin1 (1-to-1 " +
            "byte mapping) and written verbatim. Intended for ASCII control " +
            "keys; binary bytes >0x7f may not transit unchanged."
        ),
    },
    async input => {
      if (!ptyEnabled) return ptyNotConfigured("terminal_input")
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: `terminal_input: no session "${sessionRefQuery(input)}"`,
            },
          ],
          isError: true,
        }
      }
      if (input.b64 === undefined && input.text === undefined && !input.enter) {
        return {
          content: [
            {
              type: "text",
              text: "terminal_input: provide at least one of `text`, `b64`, or `enter`.",
            },
          ],
          isError: true,
        }
      }
      const content =
        input.b64 !== undefined
          ? Buffer.from(input.b64, "base64").toString("latin1")
          : (input.text ?? "")
      // Enter is sent as an ISOLATED write so paste-detecting TUIs treat the
      // CR as the Enter key (submit) rather than a trailing pasted newline.
      // See the tool description for the paste-detection rationale.
      //
      // Multi-line `content` gets wrapped in the bracketed-paste markers
      // (`\x1b[200~`…`\x1b[201~`) when the session's PTY has last announced
      // paste mode ON (`\x1b[?2004h`) — otherwise a paste-detecting TUI's
      // readline interprets each embedded `\n` as an Enter keystroke and
      // re-echoes/garbles the input. `applyBracketedPasteWrap` treats an
      // unseen/`"unknown"` mode the same as off, so sessions that never
      // toggle bracketed paste see byte-identical behavior to before. This
      // is the SAME helper used by the HTTP `terminal/input` route and the
      // PTY WebSocket `input` frame — see sessions.ts's doc.
      let ok = true
      if (content.length > 0) {
        const toWrite = applyBracketedPasteWrap(registry, desc.id, content)
        ok = registry.writeTerminalInput(desc.id, toWrite) && ok
      }
      if (input.enter) {
        ok = registry.writeTerminalInput(desc.id, "\r") && ok
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok, sessionId: desc.id }),
          },
        ],
        ...(ok ? {} : { isError: true as const }),
      }
    }
  )

  server.tool(
    "terminal_output",
    "Snapshot the recent byte buffer of a PTY session. Returns base64-encoded " +
      "bytes (the buffer is RAW including ANSI escapes) by default; pass " +
      "`clean: true` for ANSI-stripped plain text instead. Capped at the " +
      "last 4096 bytes of the ring by default — pass `lastBytes` explicitly " +
      "(up to 64 KiB) to widen the window. When a window is applied the " +
      "result carries a `truncated` flag (true when the window was filled to " +
      "capacity).",
    {
      ...sessionRefSchema(z),
      lastBytes: z
        .number()
        .int()
        .min(1)
        .max(64 * 1024)
        .optional()
        .describe(
          "Max bytes from the tail. Default 4096; the full ~64 KiB ring " +
            "remains reachable by passing `lastBytes: 65536` explicitly."
        ),
      clean: mcpBool
        .optional()
        .describe(
          "Strip ANSI codes, returning human-readable text (as `text` " +
            "instead of `b64`). Default false = raw base64."
        ),
    },
    async input => {
      if (!ptyEnabled) return ptyNotConfigured("terminal_output")
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: `terminal_output: no session "${sessionRefQuery(input)}"`,
            },
          ],
          isError: true,
        }
      }
      // PR-10: the read window defaults to the last 4096 bytes when
      // `lastBytes` is omitted; an explicit `lastBytes` (up to 64 KiB)
      // keeps today's wider-window behaviour.
      const windowBytes = input.lastBytes ?? 4096
      const buf = registry.readTerminalOutput(
        desc.id,
        windowBytes,
      )
      if (!buf) {
        return {
          content: [
            {
              type: "text",
              text: `terminal_output: session "${desc.id}" is not a PTY`,
            },
          ],
          isError: true,
        }
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                sessionId: desc.id,
                status: desc.status,
                currentPhase: desc.currentPhase,
                toolCallsThisTurn: desc.toolCallsThisTurn,
                ...(desc.secondsSinceLastActivity !== undefined
                  ? { secondsSinceLastActivity: desc.secondsSinceLastActivity }
                  : {}),
                bytes: buf.byteLength,
                truncated: buf.byteLength >= windowBytes,
                ...(input.clean
                  ? { text: stripAnsi(buf.toString("utf8")) }
                  : { b64: buf.toString("base64") }),
              },
              null,
              2,
            ),
          },
        ],
      }
    }
  )

  server.tool(
    "terminal_kill",
    "SIGTERM a PTY session and drop it from the alive set. Same effect as " +
      "`agent_kill` for the PTY family — separate name so it's obvious " +
      "what's being stopped.",
    {
      ...sessionRefSchema(z),
    },
    async input => {
      if (!ptyEnabled) return ptyNotConfigured("terminal_kill")
      const desc = resolveSessionDesc(registry, input)
      if (!desc) {
        return {
          content: [
            {
              type: "text",
              text: `terminal_kill: no session "${sessionRefQuery(input)}"`,
            },
          ],
          isError: true,
        }
      }
      const ok = registry.kill(desc.id)
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ok, sessionId: desc.id }),
          },
        ],
      }
    }
  )
}

/**
 * Re-exported from agent-tools.ts for backwards compatibility.
 * The canonical definition lives there; callers importing from this
 * module still compile.
 */
export { registerExportSessionTool, collectSubtree } from "./agent-tools.js"
export type { ExportSessionOps } from "./agent-tools.js"

/**
 * Re-exported from conversation-read.ts so callers of session-tools.ts
 * (e.g. index.ts, which registers `agent_export` from this module too)
 * have one import site for both. The canonical definition lives there.
 */
export { registerConversationReadTool, readConversation } from "./conversation-read.js"
export type { ConversationReadOps, ConversationReadInput, ConversationReadResult } from "./conversation-read.js"
/**
 * Re-exported from conversation-locate-tool.ts so index.ts has one import
 * site with the other conversation tools. Canonical definition lives there.
 */
export {
  registerConversationLocateTool,
  locateConversation,
} from "./conversation-locate-tool.js"
export type {
  ConversationLocateInput,
  ConversationLocateResult,
} from "./conversation-locate-tool.js"

/**
 * Re-exported from conversation-export.ts so callers of session-tools.ts
 * (e.g. index.ts) have one import site for the cross-adapter conversation
 * writer next to the reader above. The canonical definition lives there.
 */
export {
  registerConversationExportTool,
  exportConversation,
  writeToNativeStore,
} from "./conversation-export.js"
export type {
  ConversationExportOps,
  ConversationExportInput,
  ConversationExportResult,
  ConversationExportTarget,
} from "./conversation-export.js"
