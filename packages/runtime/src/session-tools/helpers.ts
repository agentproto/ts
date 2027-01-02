import { envNotes } from "../mcp/loader-env.js"
import { agentprotoHome } from "../agentproto-home.js"
import { type DesktopRowInfo } from "../desktop-row-info.js"
import type { ReviewRunner } from "../review/runner.js"
import { z } from "zod"
import type { QueuedPromptView, SessionDescriptor, SessionsRegistry } from "../sessions/types.js"
import { launchedByOf, launchedByText } from "../sessions/launched-by.js"
import type { DiscoveredMcp } from "../mcp/discovery.js"
import { MIN_CALL_TIMEOUT_MS, MAX_CALL_TIMEOUT_MS, type ImportedMcpEntry } from "../mcp/imports.js"
import { type ImportedSkillEntry } from "../skill-imports.js"
import { projectSessionSpeed, type SessionSpeed } from "../accounts/usage.js"
import type { ProxyToolDescriptor } from "../mcp/proxy.js"
import { compactOutcome, sanitizeOutcomeDetail, type OutcomeBy, type OutcomeDetail, type SessionOutcomeCompact } from "../lifecycle/outcome.js"
import { isReviewOrWorkflowSession } from "../sessions/list-filters.js"
import { type SessionWrapupClass, type SessionWrapupEntry } from "../lifecycle/wrapup.js"
import { type WorktreeStatusView } from "../git/status.js"
import { createBackgroundJobRegistry, type BackgroundJob } from "../automation/background-jobs.js"
import { sliceBranchGcResult, summarizeBranchGcApply, type BranchGcResultSliceInput, type BranchGcResult } from "../git/branch-gc.js"
import { summarizeSandboxCheckpointGcApply, type SandboxCheckpointGcResult } from "../sandbox/checkpoint-gc.js"
import { basename, join } from "node:path"
import { archivedInclusiveRegistry, resolveSessionRef } from "../sessions/ref.js"
import { provisioningView } from "../sessions/worktree-preparation.js"
export { provisioningView }

// Slim projection for agent_sessions_list (compact view). Kept here so
// agent-tools.ts stays under the runtime-freeze line cap.
export const compactAgentSessionItem = (s: SessionDescriptor) => ({
  id: s.id,
  kind: s.kind,
  name: s.name,
  label: s.label,
  status: s.status,
  ...(s.archived ? { archived: true as const } : {}),
  ...provisioningView(s),
  pty: s.pty,
  command: s.command,
  cwd: s.cwd,
  adapterSlug: s.adapterSlug,
  harness: s.harness ?? s.adapterSlug,
  model: s.model,
  busy: s.busy,
  ...(s.archived ? { archived: true as const } : {}),
  ...(s.remote !== undefined ? { remote: s.remote } : {}),
  ...(s.sandboxId ? { sandboxId: s.sandboxId } : {}),
  ...(s.sandboxProvider ? { sandboxProvider: s.sandboxProvider } : {}),
  ...(s.adapterSessionId ? { adapterSessionId: s.adapterSessionId } : {}),
  awaitingInput: s.awaitingInput,
  blockedOn: s.blockedOn,
  ...(s.toolFailureStreak ? { toolFailureStreak: s.toolFailureStreak } : {}),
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

/**
 * A session-addressing input: any of the three frozen keys
 * (`sessionId`/`idOrName`/`slug`), plus the legacy `id` alias some tools
 * carry. Values are `unknown` because a `...sessionRefSchema(z)` spread
 * infers them loosely in some `z.infer` paths; the helpers below coerce.
 */
export type SessionRefInput = {
  sessionId?: unknown
  idOrName?: unknown
  slug?: unknown
  id?: unknown
}

/** Narrow one addressing key to a string, if it is one. */
export function refString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

/** The caller-supplied handle, for error text — whichever spelled key it used. */
export function sessionRefQuery(input: SessionRefInput): string {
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
export function resolveSessionDesc(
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
  currentPhase?: import("../sessions/sessions.js").SessionCurrentPhase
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
export async function resolveReviewBadges(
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
export function attachReviewBadges(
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
  sessions: readonly import("../sessions/sessions.js").SessionDescriptor[],
): SessionTreeNode[] {
  const idSet = new Set(sessions.map(s => s.id))
  // Build parent→children index.
  const childrenOf = new Map<string, import("../sessions/sessions.js").SessionDescriptor[]>()
  for (const s of sessions) {
    if (s.parentSessionId && idSet.has(s.parentSessionId)) {
      const arr = childrenOf.get(s.parentSessionId)
      if (arr) arr.push(s)
      else childrenOf.set(s.parentSessionId, [s])
    }
  }
  // Identify nodes that spawned at least one child (isOrchestrator).
  const orchestratorIds = new Set(childrenOf.keys())

  const toNode = (s: import("../sessions/sessions.js").SessionDescriptor): SessionTreeNode => ({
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

/** MCP clients commonly stringify scalar arguments ("true"/"false"/"42").
 *  These coercers let a flag work whether the client sends a real JSON
 *  boolean/number or its string form — avoids opaque "expected boolean,
 *  received string" validation errors over the wire. */
export const mcpBool = z.preprocess(
  v => (v === "true" ? true : v === "false" ? false : v),
  z.boolean(),
)
export const mcpNumber = z.preprocess(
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
  /** Whether the launch proved `operator` (the call carried the operator proof, or a proved session of the same operator made it).
   *  Present with `operator`; false for a row that predates the proof. */
  operatorProved?: boolean
  /** Present only when the caller passed `operatorDigests` and the session
   *  records an operator digest: true when they differ. */
  operatorStale?: boolean
  status: SessionDescriptor["status"]
  /** Worktree-provisioning progress of a `starting` row (`queued` with a
   *  1-based `position`, or `running`, plus the `phase`) — see
   *  `SessionDescriptor.provisioning`. Absent once provisioning is over. */
  provisioning?: SessionDescriptor["provisioning"]
  worktreePreparation?: SessionDescriptor["worktreePreparation"]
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
  /** True when the row is archived (hidden from the default list). */
  archived?: boolean
  /** True when the session runs on a remote sandbox host. */
  remote?: boolean
  /** The daemon host executing the session (box id / E2B sandbox id). */
  sandboxId?: string
  /** Sandbox provider slug that owns `sandboxId`. */
  sandboxProvider?: string
  /** The harness's own resume id (Claude `--resume` id), when known. */
  adapterSessionId?: string
  awaitingInput?: boolean
  blockedOn?: SessionDescriptor["blockedOn"]
  /** Consecutive same-tool failure streak — see `SessionDescriptor.toolFailureStreak`. */
  toolFailureStreak?: SessionDescriptor["toolFailureStreak"]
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
  /** Measured throughput (tokens per second of generation / text / reasoning
   *  wall time) — see `projectSessionSpeed`. Absent for a session with no
   *  timing counters, never a zero rate. */
  speed?: SessionSpeed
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
export const launchedByField = (s: SessionDescriptor): { launchedBy?: string } => {
  const launchedBy = launchedByText(launchedByOf(s))
  return launchedBy ? { launchedBy } : {}
}

/** The derived `speed` key of a list row. Not a descriptor field, so it is
 *  computed from the descriptor's timing counters wherever a row is built —
 *  the compact projection and the public record the `fields` allowlist reads.
 *  Absent for a session with no counters, never a zero rate. */
export const speedField = (s: SessionDescriptor): { speed?: SessionSpeed } => {
  const speed = projectSessionSpeed(s)
  return speed !== undefined ? { speed } : {}
}

/** A `session_list` / `session_search` row: the public descriptor those tools
 *  serve, plus the derived `speed` block. It rides on the row, not on the
 *  descriptor, so an explicit `fields` allowlist naming `speed` still finds it
 *  — that branch reads the full record, not the compact projection. */
export type SessionListRow = Omit<SessionDescriptor, "ptyResumeEnv"> & {
  speed?: SessionSpeed
}

export const compactSessionItem = (s: SessionDescriptor): SessionListCompactItem => ({
  id: s.id,
  kind: s.kind,
  ...(s.origin ? { origin: s.origin } : {}),
  name: s.name,
  label: s.label,
  ...(s.operator ? { operator: s.operator, operatorProved: s.operatorProved === true } : {}),
  ...(s.operatorStale !== undefined ? { operatorStale: s.operatorStale } : {}),
  status: s.status,
  ...(s.provisioning ? { provisioning: { ...s.provisioning } } : {}),
  ...(s.worktreePreparation ? { worktreePreparation: { ...s.worktreePreparation } } : {}),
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
  ...speedField(s),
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
  ...(s.remote !== undefined ? { remote: s.remote } : {}),
  ...(s.sandboxId ? { sandboxId: s.sandboxId } : {}),
  ...(s.sandboxProvider ? { sandboxProvider: s.sandboxProvider } : {}),
  ...(s.adapterSessionId ? { adapterSessionId: s.adapterSessionId } : {}),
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
export type RawSessionCommand = NonNullable<SessionDescriptor["availableCommands"]>[number]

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
  envNames?: string[]
  loaderEnv?: string[]
}

export const compactDiscoveredMcp = (m: DiscoveredMcp): DiscoveredMcpCompactItem => ({
  id: m.id,
  source: m.source,
  scope: m.scope,
  name: m.name,
  type: m.type,
  ...envNotes(m.env),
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
  /** The fingerprint of the connection it resolves to (`server.identity`); absent when it cannot be named. */
  serverIdentity?: string
}

export const compactImportedMcpEntry = (
  e: ImportedMcpEntry & { serverIdentity?: string },
): ImportedMcpCompactEntry => ({
  id: e.id,
  alias: e.alias,
  addedAt: e.addedAt,
  source: e.snapshot.source,
  name: e.snapshot.name,
  type: e.snapshot.type,
  ...(e.serverIdentity !== undefined ? { serverIdentity: e.serverIdentity } : {}),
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

/** Default per-item shape for `session_queue_list`: position/origin/preview/
 *  text + the stable id needed to route `session_queue_promote`/`deliver`/
 *  `drop`. `text` carries the full prompt so a client can reopen and edit a
 *  waiting item. `queuedAt` stays behind `full: true`. */
export interface QueuedPromptCompactItem {
  id: string
  origin: string
  preview: string
  text: string
  position: number
}

export const compactQueuedPromptView = (
  q: QueuedPromptView,
): QueuedPromptCompactItem => ({
  id: q.id,
  origin: q.origin,
  preview: q.preview,
  text: q.text,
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
  shallowSource?: boolean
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
  ...(w.shallowSource !== undefined ? { shallowSource: w.shallowSource } : {}),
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
export const branchGcJobs = createBackgroundJobRegistry<BranchGcResult>({
  idPrefix: "bgc_",
  defaultDir: join(agentprotoHome(), "branch-gc", "jobs"),
})
export const sandboxCheckpointGcJobs = createBackgroundJobRegistry<SandboxCheckpointGcResult>({
  idPrefix: "scg_",
  defaultDir: join(agentprotoHome(), "sandbox-checkpoint-gc", "jobs"),
})
export interface SessionWrapupPlanResult {
  entries: SessionWrapupEntry[]
  totals: Partial<Record<SessionWrapupClass, number>>
}
export const sessionWrapupJobs = createBackgroundJobRegistry<SessionWrapupPlanResult>({
  idPrefix: "swp_",
  defaultDir: join(agentprotoHome(), "session-wrapup", "jobs"),
})

/** A `session_gc` run's result, whichever mode ran (archive/forget,
 *  `retention`, `adapterCaches`): the registry method's own reply. */
export type SessionGcResult = unknown
export const sessionGcJobs = createBackgroundJobRegistry<SessionGcResult>({
  idPrefix: "sgc_",
  defaultDir: join(agentprotoHome(), "session-gc", "jobs"),
})
export const sessionGcBackgroundView = (job: BackgroundJob<SessionGcResult>): object =>
  sessionGcJobs.backgroundView(job, {
    tool: "session_gc_status",
    hint:
      "Running in the background (it keeps going even if you never poll). " +
      "Call session_gc_status with this jobId about every 30 s; when done it " +
      "returns the same result session_gc returns inline.",
  })

export interface SessionWrapupApplyResult {
  results: Array<{ sessionId: string; ok: boolean; class?: SessionWrapupClass; action?: "closed" | "flagged"; error?: string }>
}
export const sessionWrapupApplyJobs = createBackgroundJobRegistry<SessionWrapupApplyResult>({
  idPrefix: "swa_",
  defaultDir: join(agentprotoHome(), "session-wrapup", "apply-jobs"),
})

/** Default window `worktree_gc` / `session_wrapup_plan` block for before
 *  falling back to the background view (under a ~60 s MCP client timeout). */
export const BACKGROUND_DEFAULT_WAIT_MS = 25_000
/** `session_wrapup_apply` `judgedBy` sentinel: the steward workflow's own rule verdict. */
export const STEWARD_RULES_JUDGE = "steward-rules"

/** The structured outcome fields of a tool call, with `by` defaulted from who
 *  judged it: the rules sentinel / nobody ⇒ `fallbackBy`, a `jev…` judge ⇒
 *  jev, any other judge id ⇒ agent. */
export function pickOutcomeDetail(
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

export const branchGcBackgroundView = (job: BackgroundJob<BranchGcResult>): object =>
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
export const branchGcDoneView = (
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

export const sandboxCheckpointGcBackgroundView = (job: BackgroundJob<SandboxCheckpointGcResult>): object =>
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
export const sandboxCheckpointGcDoneView = (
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

export const sessionWrapupApplyBackgroundView = (job: BackgroundJob<SessionWrapupApplyResult>): object =>
  sessionWrapupApplyJobs.backgroundView(job, {
    tool: "session_wrapup_status",
    hint:
      "Running in the background (it keeps going even if you never poll). " +
      "Call session_wrapup_status with this jobId about every 30 s; when " +
      "done, `result` is the same `{ results }` session_wrapup_apply returns inline.",
  })

export const sessionWrapupBackgroundView = (job: BackgroundJob<SessionWrapupPlanResult>): object =>
  sessionWrapupJobs.backgroundView(job, {
    tool: "session_wrapup_status",
    hint:
      "Running in the background. Call session_wrapup_status with this " +
      "jobId about every 30 s; when done it returns the same `{ entries, " +
      "totals }` session_wrapup_plan returns inline.",
  })

/** Shared `*_status` handler for jobs whose done view is just the result
 *  itself: memory first, then the on-disk result file, then not-found. */
export const backgroundStatusResult = async <T>(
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

export const ptyNotConfigured = (toolName: string): {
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

