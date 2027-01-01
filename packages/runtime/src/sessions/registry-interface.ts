/**
 * The `SessionsRegistry` interface: the public surface of the sessions
 * registry built by `createSessionsRegistry` in `../sessions.ts`. Types only.
 * Import it from `./types.js`, which re-exports it with the rest of the contract.
 */

import type { QueueBatchResult } from "./queue-batch.js"
import type {
  AdapterCacheRetentionOptions,
  AdapterCacheRetentionResult,
} from "../automation/adapter-config-retention.js"
import type {
  AddSessionArtifactInput,
  ArtifactRecord,
  GetSessionArtifactResult,
} from "./artifacts.js"
import type {
  AgentRoleRefreshOutcome,
  CloseWithOutcomeInput,
  PendingAgentOutcome,
  PendingPermission,
  PermissionRespondInput,
  PermissionRespondResult,
  RecordCommandInput,
  RecordOpenedPrInput,
  RegisterBrowserInput,
  RegisterSessionInput,
  SandboxReattachOutcome,
  SandboxReattachResult,
  SandboxSessionStats,
  SessionWatcherInfo,
  SetSessionEffortResult,
  SetSessionModelResult,
  SetSessionPostureResult,
  SpawnAgentInput,
  SpawnAgentPendingInput,
  SpawnPtyInput,
  SpawnSessionInput,
  StopOutcomeInput,
  WakeWarning,
} from "./types.js"
import type { BracketedPasteMode } from "./terminal-output.js"
import type { Decision } from "../permissions/permissions.js"
import type {
  EagerResumeOutcome,
  SessionCrashReason,
  SessionRetiredCause,
  SessionRetiredEvent,
} from "../lifecycle/resume.js"
import type {
  EnqueuePromptResult,
  PendingPromptSweepSummary,
  PromptTicketEvent,
  PromptTicketState,
  QueuedDigest,
  QueuedPrompt,
  QueuedPromptView,
  SendMessageResult,
  WaitForMessagesResult,
} from "./prompt-queue.js"
import type { Grant } from "@agentproto/policy"
import type { McpAppToolCallRecord } from "../mcp/apps-host.js"
import type { MessageFilter, SessionMessage } from "../messaging/session-message.js"
import type { Posture } from "../config/session-config.js"
import type { PrFooterState } from "../git/provenance-stamp.js"
import type { SandboxDeliveryRecord, SandboxDeliveryTarget } from "../sandbox/delivery.js"
import type { SessionBackgroundTask } from "../automation/background-task-wake.js"
import type { SessionConfigChangedEvent } from "./event-bus.js"
import type { SessionDescriptor } from "./descriptor.js"
import type { SessionEndReason } from "../lifecycle/end-reason.js"
import type { SessionPlacement } from "../placement-ladder.js"
import type { SessionRetentionOptions, SessionRetentionResult } from "../automation/session-retention.js"
import type { SessionSummary } from "./summary.js"
import type { ToolCallRecord } from "../tools/tool-call-record.js"
import type { WorktreeProvisionProgress } from "../git/isolation.js"
import type { CompactTerminalRowsResult } from "./registry-compaction/terminal-rows.js"
import type { RecordedRows } from "./restart-link.js"

export interface SessionsRegistry {
  /** Number of session descriptors retained in the in-memory cold tier. */
  coldHistorySize?(): number
  /** Every row with its recorded pid, hot and cold. See `restart-link.ts`. */
  recordedRows(): RecordedRows
  spawn(input: SpawnSessionInput): SessionDescriptor
  /** Adopt a ChildProcess that was spawned outside the registry —
   *  e.g. by the tunnel server when the host dispatches a spawn
   *  frame. The registry attaches its stdout/stderr listeners and
   *  tracks the descriptor so the child shows up in /sessions and
   *  the LocalDaemonSessionsCard. The caller keeps lifecycle
   *  ownership (kill / wait); this is purely for observability.
   *  Returns the descriptor for the registered session. */
  register(input: RegisterSessionInput): SessionDescriptor
  /** Register an already-built agent session (caller resolves the
   *  adapter + builds the runtime). Sets kind="agent-cli", consumes
   *  the optional initial prompt synchronously, returns the
   *  descriptor. The agent stays alive — call `sendPrompt(id, ...)`
   *  for follow-up turns until `kill(id)` closes it. */
  spawnAgent(input: SpawnAgentInput): SessionDescriptor
  /** Register a STARTING placeholder for an agent-cli spawn whose worktree
   *  provisioning (or other pre-flight work) hasn't finished yet — the
   *  async-worktree-provisioning half of WP-F. Every field `spawnAgent`
   *  would otherwise consume up front is known already (model/label/
   *  parentage/etc. never depend on the tree existing); only the
   *  agentSession-derived fields (pid, adapterSessionId, commandPreview,
   *  resumable) are missing, because the driver hasn't started yet. `cwd`
   *  is the caller's BEST KNOWN cwd at this point — the pre-worktree repo
   *  path when the final worktree path isn't minted yet — and gets
   *  overwritten by `settlePendingAgent`'s real `cwd` once known. Returns a
   *  stable id + `status: "starting"` immediately; no initial prompt is
   *  dispatched here (see `settlePendingAgent`'s `initialPrompt` — a
   *  prompt must never be sent into a tree that isn't built yet). */
  spawnAgentPending(input: SpawnAgentPendingInput): SessionDescriptor
  /** Resolve a placeholder created by `spawnAgentPending`, once the deferred
   *  work (worktree provisioning + the driver's `startSession`) finishes.
   *
   *  `ok: true` binds the now-live `agentSession`, refreshes `cwd`/
   *  `worktreePath`/`worktreeId` from the FINAL cwd, flips `status` to
   *  `"running"`, and — only now, with the tree and the driver session both
   *  real — fires the deferred `initialPrompt` (fire-and-forget, same as
   *  `spawnAgent`'s own initial-prompt dispatch).
   *
   *  `ok: false` flips `status` to `"error"` and stamps `lastError` with the
   *  (readable) failure reason, so a spawn that can never run ends VISIBLY
   *  instead of sitting in `"starting"` forever — mirrors `markCrashed`'s
   *  terminal-failure shape. Emits `session:exited` either way nothing sits
   *  silently; a webhook/policy gate watching this id learns the outcome
   *  without polling.
   *
   *  Race guard: a no-op (and, on `ok: true`, a best-effort teardown of the
   *  just-started `agentSession` — never leak a live, unsupervised process)
   *  when the placeholder is no longer `"starting"` — e.g. an operator
   *  killed it mid-provision. A terminal descriptor is never resurrected.
   *  Also a no-op for an unknown id (the row was removed entirely). */
  settlePendingAgent(id: string, outcome: PendingAgentOutcome): void
  /** Record a provisioning progress report for `id`: updates the row's
   *  {@link SessionProvisioning} (`queued` / `started` / `phase`; `done`
   *  clears it) and emits `session:provisioning` on the bus. Also emits for an
   *  id with no registry row (a synchronous provision, whose session doesn't
   *  exist until it finishes) — only the descriptor update is skipped. Never
   *  touches a row that already left `starting`. */
  bindWorktreePreparation(id: string, cancel: () => void): void
  reportWorktreePreparation(id: string, state: NonNullable<SessionDescriptor["worktreePreparation"]>): void
  reportProvisioning(id: string, progress: WorktreeProvisionProgress): void
  /** Append the live stdout/stderr of a still-`starting` row's provisioning
   *  (deps / `worktree.setup` hooks) to its output, one `[phase] line` per
   *  complete line, so `agent_output` shows progress during a long setup. A
   *  no-op for an unknown row or one that already left `starting`. */
  appendProvisioningOutput(id: string, text: string, stream: "stdout" | "stderr"): void
  /** Spawn a process under a real PTY (node-pty). Bytes flow through
   *  the registry's byte ring buffer + emitter; attach with
   *  `attachPty(id, ...)`. Throws when the registry was constructed
   *  without a `spawnPty` factory (node-pty optional dep missing). */
  spawnPty(input: SpawnPtyInput): SessionDescriptor
  /** Register a COMPLETED `command_execute` (or cron `kind:"command"`
   *  action) invocation as its own `kind: "command"` session. Unlike
   *  `spawn`/`spawnAgent`/`spawnPty`, there's no live process to track —
   *  the command already ran to completion via `runCommand` before this
   *  is called — so the descriptor is minted already "finished"
   *  (status exited/error, startedAt backdated by `durationMs`,
   *  endedAt now) and its full result is written to that session's own
   *  `events.jsonl` (see command-log.ts), the same per-id path an
   *  agent-cli session's structured transcript uses. Synchronous: the
   *  descriptor (and its id) is available immediately, the JSONL write
   *  itself is fire-and-forget internally. */
  recordCommand(input: RecordCommandInput): SessionDescriptor
  /** Record a successfully-created pull request against an existing session.
   * Idempotent for the same adapter + URL, which makes a retry after a
   * response-loss safe without duplicating provenance. Returns undefined
   * when the session was removed before the result could be recorded. */
  recordOpenedPr(
    sessionId: string,
    input: RecordOpenedPrInput,
  ): SessionDescriptor | undefined
  /** Persist provenance-footer bookkeeping onto an already-recorded PR (the
   *  body hash at the last stamp, the removal count, and the stop flag). A
   *  no-op when the session or the PR is unknown. */
  recordPrFooterState(
    sessionId: string,
    url: string,
    state: PrFooterState,
  ): SessionDescriptor | undefined
  /** Read back a `kind:"command"` session's full logged result (the
   *  `CommandLogEntry` `recordCommand` wrote). Resolves to null when the
   *  session isn't a command session or has no recorded entry. Routed
   *  through the registry (rather than callers importing
   *  `readCommandLogEntry` directly) so the read always targets the same
   *  base directory `recordCommand` wrote to — that dir is test-overridable
   *  (`transcriptDir`) and callers outside sessions.ts have no other way
   *  to know it. */
  readCommandLog(sessionId: string): Promise<import("../command-log.js").CommandLogEntry | null>
  /** Read back every normalized `ToolCallRecord` a session has logged —
   *  the unified entries `tool_calls_list` reads. Works for a
   *  `kind:"command"` session (recordCommand writes exactly one) and for a
   *  `kind:"agent-cli"` session (transcript-writer writes one per finished
   *  tool call). Routed through the registry for the same base-directory
   *  reason as `readCommandLog`. Returns `[]` rather than throwing when the
   *  session has none. */
  readToolCallRecords(sessionId: string): Promise<ToolCallRecord[]>
  /** Read back every durable `usage_snapshot` a session has logged, in
   *  on-disk order — the cumulative per-turn/exit snapshots the usage-rollup
   *  surface aggregates. Routed through the registry for the same
   *  base-directory reason as `readToolCallRecords`. Returns `[]` rather than
   *  throwing when the session has none. */
  readUsageSnapshots(
    sessionId: string,
  ): Promise<import("../accounts/usage-rollup.js").UsageSnapshotRecord[]>
  /** Register an already-running browser service adapter as a tracked
   *  session (kind="browser"). Idempotent by identity — each call
   *  mints a fresh session id. The `stop` callback is invoked by
   *  `kill()` best-effort. */
  registerBrowser(input: RegisterBrowserInput): SessionDescriptor
  /** Record a sighting of a session the daemon did not spawn (a Claude
   *  Desktop / `claude` CLI session calling `/mcp` with `?callerSessionId=`).
   *  - unknown `id` + a `host` → registers an `external` row (no process; it
   *    only owns an inbox) and returns it;
   *  - an existing `external` row → refreshes `lastSeenAt` (reviving it when
   *    it expired, unless it was deliberately ended) and returns it;
   *  - any other existing row, or an unknown `id` without `host` → no-op,
   *    `undefined` (today's behaviour is unchanged). */
  touchExternal(input: {
    id: string
    host?: string
    name?: string
    cwd?: string
    hostSessionId?: string
    /** Daemon session that created the conversation; first writer wins. */
    ownerSessionId?: string
    /** Workspace the host conversation belongs to (resolved from its cwd);
     *  absent leaves the stored one as is. */
    workspaceSlug?: string
    /** Host registration `entrypoint` (e.g. `claude-desktop-3p`); absent leaves the stored one. */
    entrypoint?: string
    /** Host-reported permission mode; absent leaves the stored one as is. */
    permissionMode?: string
  }): SessionDescriptor | undefined
  /** Send a follow-up turn to a live agent session and AWAIT it. Throws
   *  when the session is missing, not an agent-cli kind, dead (exited/
   *  killed/error and unresumable — `SessionNotAliveError`), or busy
   *  (mid-turn). The events stream into the existing ring buffer +
   *  line emitter so /stream consumers see them as they arrive.
   *
   *  During compaction (including its checkpoint) or a reserved queue
   *  dispatch, both prompt methods park new input even with `interrupt`.
   *  This method waits for its own queued turn to end.
   *  Otherwise `opts.interrupt` behaves as it does on `enqueuePrompt`:
   *  a mid-turn session has its in-flight turn cancelled and settled
   *  before admission, so this prompt redirects the SAME live session
   *  instead of hitting the busy rejection. Ignored (identical to the
   *  default) when the session is idle. Omitted or `false` reproduces
   *  the previous mid-turn rejection byte-for-byte. */
  sendPrompt(
    id: string,
    message: unknown,
    opts?: {
      interrupt?: boolean
      source?: string
      system?: string
      forceResume?: boolean
      /** Attested sender envelope of a non-human prompt (see `enqueuePrompt`). */
      promptEnvelope?: SessionMessage
      /** Opt in to the cold-wake guard (see `enqueuePrompt`'s `coldWakeGuard`). */
      coldWakeGuard?: boolean
    }
  ): Promise<void>
  /** Fire-and-forget variant of `sendPrompt` for the TURN ITSELF only.
   *  Admission (resume attempt + the missing/wrong-kind/dead/busy
   *  checks `sendPrompt` throws) is AWAITED before this resolves, so a
   *  dead or busy session rejects instead of silently reporting
   *  success — only resolves once the turn has actually started.
   *  Errors during the turn's own execution (network drop, child died
   *  mid-turn) are pushed into the ring buffer as `[error]` lines so
   *  `/stream` subscribers see them. Used by the web UI's chat input
   *  and MCP `agent_prompt`, where a long turn would otherwise freeze
   *  the caller.
   *
   *  `opts.interrupt` lets a caller redirect a mid-turn session instead
   *  of hitting the busy rejection: the in-flight turn is cancelled
   *  (`agentSession.cancel()`), admission waits for that turn to
   *  actually settle (busy flips false — no fixed sleep), then the new
   *  prompt is admitted + fired on the SAME live session. Ignored
   *  (identical to the default) when the session is idle. Omitted or
   *  `false` reproduces today's mid-turn rejection byte-for-byte. */
  /** `opts.source` on either prompt verb is the turn's provenance
   *  (`agent:<sessionId>` when another session injected it — see
   *  `SessionObserver.recordPrompt`); recording-only, never behavioral.
   *
   *  Outside compaction and reserved dispatch, the FIFO is opt-in (omitted/false
   *  reproduces the byte-for-byte busy rejection above, unchanged):
   *  when the session is mid-turn AND `queue` is true, the prompt is
   *  appended to `SessionDescriptor.promptQueue` instead of being
   *  rejected, and this resolves immediately WITHOUT dispatching
   *  anything — `dispatchQueuedPrompt` fires it once the current (and
   *  any earlier-queued) turns finish. `opts.force` only matters
   *  alongside `queue`: it inserts at the FRONT of the queue instead of
   *  the back, jumping everything already waiting, but — unlike
   *  `interrupt` — never touches the live turn. `opts.queueId` lets the
   *  caller pin the queued item's id up front (the HTTP layer does this
   *  so it can echo the id straight back in its response); omitted, one
   *  is minted here. On an IDLE session `queue`/`force`/`queueId` are
   *  no-ops — admission falls straight through to the normal dispatch
   *  path below, identical to `queue` omitted. `interrupt` is checked
   *  first: an `{interrupt: true, queue: true}` pair interrupts (never
   *  queues) except during compaction or reserved dispatch. */
  enqueuePrompt(
    id: string,
    message: unknown,
    opts?: {
      interrupt?: boolean
      source?: string
      /** Display origin for the after-the-fact queue UI ("user" for a
       *  human operator, agent/child when another session injected this).
       *  Sets `QueuedPrompt.origin` — see that field; does NOT influence
       *  transcript provenance (`source` does that). */
      origin?: string
      queue?: boolean
      force?: boolean
      queueId?: string
      /** Caller-reserved prompt ticket. It becomes the queue item id when the
       *  prompt is parked, and tags the turn the prompt starts, so
       *  {@link SessionsRegistry.onPromptTicket} / `promptTicketState` /
       *  `cancelPromptTicket` can follow this exact prompt whatever happens to
       *  the queue around it. Wins over `queueId`. */
      promptId?: string
      /** A typed inter-session message (see `QueuedPrompt.envelope`). When
       *  set, the turn is built from the envelope and `message` is ignored:
       *  rendered as an `<agentproto-message>` tag, recorded as
       *  `session-message` (never `user-prompt`), never matched as a
       *  structured-question answer, and noted in the SENDER's transcript
       *  as `session-message-sent`. */
      envelope?: SessionMessage
      /** A plain prompt sent by another session (`agent_prompt`): the
       *  daemon-attested sender envelope rendered around the prompt at
       *  delivery (turn, queue drain, steer). Stays a prompt — transcript
       *  user-prompt, tickets and structured-answer routing are unchanged —
       *  and a slash command is sent verbatim without the envelope so the
       *  adapter still sees its leading `/`. */
      promptEnvelope?: SessionMessage
      /** Explicitly revive a RETIRED row (`isRetired`) that this prompt
       *  would otherwise be refused on (`session_superseded` /
       *  `session_retired`). Operator override; never set by automation. */
      forceResume?: boolean
      /** `true`: this prompt may be redirected to a cold-wake continuation
       *  (`contextContinuity.coldWakeGuard`); its caller follows the old
       *  session's `continuedTo`. Set only by the HTTP prompt route. Unset:
       *  the prompt always runs on this session id. */
      coldWakeGuard?: boolean
      /** On the queue arm, inject this prompt into the target's RUNNING turn
       *  at the next safe point (ACP steering) instead of waiting for the
       *  turn to end — when the agent advertises steering. FIFO among steered
       *  prompts. Ignored for envelopes and child-sourced prompts; absent ⇒
       *  today's park-until-turn-end. A refused steer leaves it queued. */
      steer?: boolean
      /** Deadline in ms: a prompt still queued past it is force-delivered by
       *  the pending-prompt sweep per `deliverVia`. */
      deliverWithinMs?: number
      /** `steer` — inject only (stay queued if it can't); `interrupt` —
       *  cancel the turn and run it; `auto` (default) — steer, else interrupt. */
      deliverVia?: "auto" | "steer" | "interrupt"
      /** Coalescing key (`sentinel-coalesce.ts`'s `coalesceKeyFor`, prefixed
       *  `sentinel:`): on the queue arm, an item already waiting with this
       *  key is REPLACED in place (newest message wins, id + position kept,
       *  `coalescedCount` incremented) instead of a second item being pushed. */
      coalesceKey?: string
      /** Retry-safe admission key: once a prompt carrying this key is
       *  ACCEPTED (queued or dispatched), a later `enqueuePrompt` with the
       *  same key inside the 24 hour window returns `delivery: "duplicate"`
       *  and delivers nothing. Trimmed; must be 1 to 200 characters. A
       *  duplicate does not interrupt, resume, compact, trace, or touch the
       *  inbox or queue. Dropping a waiting item keeps its key. Not
       *  supported together with `envelope`. */
      dedupeKey?: string
      /** Caller label for the interrupt this prompt's `interrupt: true` arm
       *  performs (default `"enqueuePrompt"`). It rides the turn-end as
       *  `interruptedBy`, which is how a daemon subsystem tells the
       *  interruption IT caused on purpose from a person's Stop or an agent's
       *  redirect — `turn-retry` must not mistake its own cut for a turn that
       *  recovered. */
      interruptBy?: string
      /** Digest payload for a freshly queued item (follow digests). */
      digest?: QueuedDigest
      /** On replacement only: synchronously merge with the item actually
       *  still waiting under `coalesceKey`. Returned `message`/`envelope`
       *  replace the fresh ones and `digest` becomes the queued payload. */
      merge?: (existing: QueuedPrompt) => {
        message: string
        envelope?: SessionMessage
        digest: QueuedDigest
      }
    }
  ): Promise<EnqueuePromptResult>
  /** One pass over every prompt queue: force-deliver items past their
   *  `deliverWithin` deadline, and notify the sender (typed `notice` into the
   *  caller's — else the target's parent's — inbox) once per item that has
   *  waited past `staleMs`. Stale operator and parent prompts move ahead of
   *  child wakes, and opted-in steering is retried outside compaction. */
  sweepPendingPrompts(opts?: { now?: number; staleMs?: number }): Promise<PendingPromptSweepSummary>
  /** Cancel one not-yet-dispatched item in `SessionDescriptor.promptQueue`
   *  by id — the composer's per-item "remove" action. Idempotent: an
   *  unknown session or an id that's already gone (dispatched, already
   *  removed, or never existed) resolves `{removed: false}` rather than
   *  throwing, same shape as `interruptSession`'s no-op-is-not-an-error
   *  contract. */
  removeQueuedPrompt(id: string, queueId: string): { removed: boolean }
  /** Subscribe to the lifecycle of prompt tickets (see {@link PromptTicketEvent}). Returns an unsubscribe. */
  onPromptTicket(listener: (ev: PromptTicketEvent) => void): () => void
  /**
   * Reserve the prompt ticket of a session's FIRST turn before the session exists (`agent_start` with a prompt, whose
   * session id the caller chose up front): the first turn that session runs is tagged with `promptId`. Call
   * `releaseFirstTurnTicket` if the spawn fails, so the entry never lingers.
   */
  expectFirstTurnTicket(id: string, promptId: string): void
  releaseFirstTurnTicket(id: string): void
  /** Where the ticket stands: waiting in the queue, in flight (its turn is running or about to), or unknown. */
  promptTicketState(id: string, promptId: string): PromptTicketState
  /**
   * Cancel ONE prompt ticket and nothing else, atomically on the session (no await between reading the ticket's
   * state and acting on it, so a cancel racing the queue-to-turn move either drops the ticket or interrupts its turn):
   *  - queued: removed from the queue (`dropped`);
   *  - in flight: the turn is interrupted as `interruptSession` does (`interrupted`); rejects when the harness
   *    cannot cancel a turn;
   *  - anything else (ended, dropped, never known, another turn is running): `noop`, no effect on the session.
   */
  cancelPromptTicket(id: string, promptId: string): Promise<{ outcome: "dropped" | "interrupted" | "noop" }>
  /** Deliver a daemon-attested typed message (`msg.to` is the recipient;
   *  `from` must already be computed from the verified caller), routed by
   *  `msg.urgency` (AIP-46 §Delivery tiers):
   *   - a matching pending `waitForMessages` wins over every tier (waiter
   *     first — returned as that call's result, never also injected);
   *   - `fyi` — durable inbox only, no wake;
   *   - idle recipient — any other tier starts its own turn now;
   *   - busy + `next-turn` — queued behind the current turn;
   *   - busy + `steer` — injected into the running turn when the daemon's
   *     OWN prompt is in flight (never an autonomous cycle), the agent can
   *     steer, and the per-recipient rate limit allows; else `next-turn`;
   *   - busy + `interrupt` — cancels the turn and delivers — only when
   *     `allowInterrupt` (the caller's grant); otherwise downgraded to
   *     `steer`.
   *  `urgencyApplied` reports the tier actually used. Throws when the
   *  recipient is missing or not alive. */
  sendMessage(
    msg: SessionMessage,
    opts?: {
      source?: string
      origin?: string
      allowInterrupt?: boolean
      /** The `session.message` decision the entry point got from
       *  `decide()` (permissions.ts). When present, the sink refuses the
       *  message (`PermissionDeniedError`) unless it allows `msg.to`. The
       *  session-to-session entry points (message tools, `message_parent`,
       *  the HTTP route, the box relay) always pass one; daemon-internal
       *  notices (sentinels, follows, supervisors) do not yet. */
      decision?: Decision
      /** Coalescing key — carried through to `enqueuePrompt`'s queue arm
       *  (sentinel notices use this so a burst about one PR/commit becomes
       *  one queued item). */
      coalesceKey?: string
      /** Follow-digest payload for a freshly queued item. */
      digest?: QueuedDigest
      /** Merge callback carried through to `enqueuePrompt`'s queue arm. */
      merge?: (existing: QueuedPrompt) => {
        message: string
        envelope?: SessionMessage
        digest: QueuedDigest
      }
    },
  ): Promise<SendMessageResult>
  /** Block until a message matching `filter` is in `id`'s inbox (returns at
   *  once when one already is), or `timeoutMs` elapses. Matched messages are
   *  consumed: stamped `delivered.via:"wait"`, removed from the prompt queue
   *  (so they're never also injected as a turn), and — when `ack` (default)
   *  — removed from the inbox. Sets `blockedOn:"inbox"` while parked. */
  waitForMessages(
    id: string,
    filter: MessageFilter,
    opts: { timeoutMs: number; ack?: boolean; signal?: AbortSignal },
  ): Promise<WaitForMessagesResult>
  /** Read `id`'s inbox (un-consumed messages), newest last. */
  listInbox(id: string, filter?: MessageFilter & { limit?: number }): SessionMessage[] | null
  /** Find a message `id` RECEIVED (still in its inbox, or already consumed
   *  and only in its transcript) — how `message_reply` routes to the
   *  original sender. `undefined` when `id` never received `messageId`. */
  findReceivedMessage(id: string, messageId: string): SessionMessage | undefined
  /** Ack (remove) messages from `id`'s inbox — and from its prompt queue, so
   *  an acked-but-still-queued message is never delivered afterwards. */
  ackInbox(id: string, ids: readonly string[] | "all"): { acked: string[] }
  /** Record that `id` acked messages with `inbox_ack({ noop: true })`, for
   *  the turn currently in flight (`turnsCompleted + 1`). Multiple noop acks
   *  in the same turn increment a per-turn count; any acked `blocker`/
   *  `question` marks the turn as needing attention. The turn recorder reads
   *  this to decide `silent` and clears it at turn end. */
  recordNoopAck(id: string, acked: readonly SessionMessage[]): void
  /** Snapshot a session's prompt queue for inspection — the after-the-fact
   *  view of what's sitting in `SessionDescriptor.promptQueue` right now.
   *  Runs the shared preview + full-text + origin-label derivation so every
   *  consumer (the `session_queue_list` MCP tool, `GET /sessions/:id/queue`,
   *  the CLI, the VS Code panel) sees identical text. `position` is the array index
   *  (0 = next to dispatch), not stored — derived per call. Returns `null`
   *  when the session is unknown (the caller surfaces 404). */
  listQueuedPrompts(id: string): QueuedPromptView[] | null
  /** Reorder-only force: move an already-queued item to the FRONT of the
   *  queue (position 0) WITHOUT touching any turn currently in flight — it
   *  becomes next-to-dispatch once the current turn (if any) ends. The
   *  queue-reordering counterpart to `deliverQueuedPrompt`'s interrupt-and-
   *  dispatch; the two are deliberately distinct operations. Returns
   *  position after promotion (0 when promoted, -1 when the item/session
   *  isn't found). Never mutates the array in place (the webview diff rules
   *  on `!==` per field). */
  promoteQueuedPrompt(id: string, queueId: string): { promoted: boolean; position: number }
  /** Deliver-now: interrupt whatever's mid-flight (same effect + shared
   *  helper as `enqueuePrompt`'s `interrupt` arm) and immediately dispatch
   *  THIS specific queued item as the new turn, removing it from the queue.
   *  The "I need this NOW" op — distinct from `promoteQueuedPrompt` (which
   *  only reorders; deliver-now cannot wait for the current turn to end).
   *
   *  Implemented as promote-to-front + interrupt: the cancelled turn's
   *  own `dispatchQueuedPrompt` (in its finally) then drains the promoted
   *  item — and only that item; the rest wait for a natural turn-end —
   *  into a fresh turn. On an idle session (nothing to interrupt) the
   *  promoted item is dispatched directly. Returns:
   *    `{ delivered: false, reason }` — `"no-session"` / `"not-in-queue"`;
   *    `{ delivered: true, interrupted: boolean }` otherwise. */
  deliverQueuedPrompt(
    id: string,
    queueId: string
  ): Promise<{ delivered: boolean; reason?: string; interrupted?: boolean }>
  /** Deliver several queued items NOW as ONE turn, in queue order, with at
   *  most one interrupt (see `queue-batch.ts`). `null`: no such session.
   *  Throws, leaving the queue untouched, when delivery is held (compaction). */
  deliverQueuedBatch(id: string, queueIds: readonly string[]): Promise<QueueBatchResult | null>
  /** A currently-RUNNING background task's info plus a tail of its output
   *  file, for the UI's "click a live background-task row to peek at its
   *  output" affordance. Scoped to `SessionDescriptor.backgroundTasks` on
   *  purpose — a settled task is dropped from that list moments after it
   *  reports terminal status (see `noteBackgroundTask`), so this never
   *  becomes an arbitrary-file-read: the caller supplies a `taskId`, never a
   *  path, and only a path the agent itself already reported for a task
   *  still tracked as running is ever read. Returns `null` when the session
   *  or the task is unknown (the caller surfaces 404); `tail` is `null` when
   *  the task has no `outputFile` or the file can't be read (not yet
   *  created, already rotated away, ...). */
  readBackgroundTaskTail(
    id: string,
    taskId: string
  ): { task: SessionBackgroundTask; tail: string | null } | null
  /** Eagerly resume ONE dead-but-resumable agent-cli session IN PLACE,
   *  WITHOUT a prompt — the boot-time counterpart to the lazy resume that
   *  `sendPrompt`/`enqueuePrompt` trigger on the first prompt after a restart
   *  (session-survivability plan §5, PR-4). Routes through the exact same
   *  `maybeResumeAgent` code path as the lazy trigger, so #634's billing-auth
   *  re-resolution, #635's `session:resumed` event + interrupted banner, and
   *  #636's persisted attempt cap all apply for free.
   *
   *  Eager-eligibility is stricter than the lazy path: on top of `isResumable`
   *  it requires `endedReason === "daemon-restart"` (idle-or-mid-turn killed by
   *  a restart — never an operator kill, natural exit, error, or archive) and
   *  `canResume` (under the attempt cap). It adds the two eager-only pre-flights
   *  the lazy path deliberately skips: `cwd`-exists-on-disk (a missing worktree
   *  fails clean and COUNTS an attempt) and worktree-generation match (a marker
   *  mismatch skips without an attempt). It NEVER fresh-spawns — an adapter that
   *  rejects the id leaves the row dead-but-lazy-resumable, reported as
   *  `failed:"resume-failed"`, rather than minting a new session (that fallback
   *  is `session_restart`'s alone). Idempotent + no-throw: an already-live,
   *  ineligible, or cap-exhausted row returns a `skipped` outcome without
   *  touching the adapter, so the bounded boot pass can call it per row and
   *  tally the results. */
  resumeOnBoot(id: string): Promise<EagerResumeOutcome>
  /** Opaque id unique to this registry instance — one per daemon boot.
   *  Stamped as `interruptedAtBoot` on rows the boot reload finds interrupted,
   *  so `interruptedAtBoot === bootId` means "interrupted by the restart that
   *  preceded THIS boot" (continue-interrupted). */
  readonly bootId: string
  /** Absolute base dir this registry's per-session transcripts AND index
   *  sidecars live under — the SAME dir the writers use (`sessions.eventsDir`
   *  config > default). Exposed so `session_search`/`session_recap` (and a
   *  daemon-startup backfill) read the sidecars this registry writes without
   *  re-deriving the path. */
  readonly transcriptBaseDir: string
  /** Flush any throttled index-sidecar writes immediately. Called at
   *  shutdown; exposed so a test can assert a trailing write landed without
   *  waiting out the throttle window. Best-effort and synchronous. */
  flushSessionIndexes(): void
  /** Book one automatic continue prompt against `id` (increment
   *  `autoContinueAttempts`, stamp `lastAutoContinueBoot = bootId`) and
   *  persist. Called by the continue-on-boot pass BEFORE it sends, so the
   *  no-loop bound holds even when the continue turn is itself cut off by the
   *  next restart. No-op for an unknown id. */
  recordAutoContinue(id: string): void
  /** Cancel the in-flight turn on a live agent-cli session and leave the
   *  session itself alive and idle — the bare "interrupt, no next prompt"
   *  primitive `sendPrompt`/`enqueuePrompt`'s `opts.interrupt` arm lacks
   *  on its own, since that arm always exists to redirect onto a NEW
   *  prompt. Reuses the same `interruptInFlightTurn` helper those two
   *  share.
   *
   *  Idempotent by design: idle, unknown-alive (starting/running only —
   *  same liveness `validateAgentTurn` checks), or already-terminal
   *  (exited/killed/error) all resolve `{ wasBusy: false }` rather than
   *  throwing — a no-op interrupt is not an error. Throws only when the
   *  id is unknown, or when `cancel()` itself rejects ("does not support
   *  interrupt", propagated from `interruptInFlightTurn`).
   *
   *  `opts.by` is the caller label that rides the resulting turn-end as
   *  `interruptedBy` (default `"interruptSession"`). A daemon subsystem that
   *  cuts a turn on purpose names itself there — `turn-retry` passes its own
   *  label so the retry can tell its own interruption from an operator's
   *  Stop or an agent's redirect, which it must still never retry. */
  interruptSession(id: string, opts?: { by?: string }): Promise<{ wasBusy: boolean }>
  /** Tell the sender of a session's last instruction that its retries are
   *  over — a typed `notice` into that sender's inbox, so a console that was
   *  told `delivered` is never left with silence. A row with no parent session
   *  (a human's own session) has no inbox to reach: no-op, and the transcript
   *  notice stays the record. Never throws; a failed send only logs. */
  notifyPromptSender(id: string, text: string): Promise<void>
  /**
   * Switch the model on a LIVE agent-cli session without restarting it —
   * the mid-session counterpart to `spawnAgent`'s `input.model` (which
   * only applies at spawn time). Delegates to the driver session's own
   * `setModel` (see `AgentSessionLike.setModel`), which dispatches on the
   * adapter's `models.apply` strategy (`config`/`command`/`arg`) and never
   * throws on a rejected switch.
   *
   * On `{applied:true}`, updates `SessionDescriptor.model` so
   * `session_list`/SSE reflect the switch and emits a
   * `session:config-changed {axis:"model"}` event on the session event bus
   * (plus a back-compat `session:model-changed` alias). On `{applied:false}`
   * the descriptor and event bus are untouched — nothing changed, so nothing
   * to announce.
   *
   * Throws (not a structured result) for the two "this request doesn't
   * even make sense" cases: an unknown session id, or a session that
   * isn't an agent-cli kind (or whose driver session predates `setModel`
   * entirely) — both are caller errors, not an adapter's refusal.
   */
  setModel(id: string, modelId: string): Promise<SetSessionModelResult>
  /**
   * Announce a single `SessionConfig` axis change on the session event bus
   * (SPEC step 6). `setModel` emits its `session:config-changed` event inline,
   * but restart-with-override (`restartAgentSession`, session-restart-core.ts)
   * lives OUTSIDE the registry — it re-resolves auth and re-spawns a fresh
   * session — so it announces each changed axis (access/route/posture/…) of the
   * new session through this one method rather than reaching into the private
   * event bus. No-op when the registry was constructed without a `sessionEvents`
   * bus (the emit is best-effort observability, never load-bearing). The caller
   * builds the fully-typed event (axis + value already reflected on the new
   * descriptor); the registry only forwards it. */
  emitConfigChanged(ev: SessionConfigChangedEvent): void
  /**
   * Announce a `session:harness-warning` for a session — an explicit,
   * non-fatal "the host could not honor part of what was asked" notice (the
   * app-boundary fs zones not enforceable on this harness, …). Best-effort
   * observability; no-op when the registry has no event bus.
   */
  emitHarnessWarning(sessionId: string, warnings: readonly string[], label?: string): void
  /**
   * Switch the reasoning/compute budget (effort) on a LIVE agent-cli session
   * without restarting it — the live-effort verb (SPEC §4.2, build step 5),
   * `POST /sessions/:id/effort` + `agent_set_effort`. Delegates to the driver
   * session's `setEffort` (ACP `set_config_option(configId:"effort")`); effort
   * is model-dependent (SPEC §3.9), so a label the current model rejects is a
   * soft `{applied:false, reason}` (SPEC risk R7), never thrown.
   *
   * On `{applied:true}` updates `SessionDescriptor.effort` and emits
   * `session:config-changed {axis:"effort"}`; on `{applied:false}` the
   * descriptor and bus are untouched. Throws (caller error, not an adapter
   * refusal) for an unknown session id or a non-agent-cli session — same
   * contract as `setModel`.
   */
  setEffort(id: string, effort: string): Promise<SetSessionEffortResult>
  /**
   * Switch the posture on a LIVE agent-cli session (SPEC §4.2, build step 5),
   * `POST /sessions/:id/posture` + `agent_set_posture`. When the requested
   * posture maps to a NATIVE advertised harness mode (`resolvePosture` →
   * `native`), it's switched live via the driver's `setSessionMode`
   * (`applied:true`, descriptor + `session:config-changed {axis:"posture"}`
   * emitted). When there is NO native mode (prompt-injected / env-applied /
   * a raw mode the session no longer advertises), it is NOT forced live — it
   * resolves `{applied:false, reason:"requires-restart"}` so the caller routes
   * it through restart-with-override (step 6, not implemented here). Throws for
   * an unknown session id or a non-agent-cli session, same as `setModel`.
   */
  setPosture(id: string, posture: Posture): Promise<SetSessionPostureResult>
  /** Stamp `lastActivityAt` on a live agent-cli session's descriptor
   *  and schedule a debounced persist. Called from the `onActivity`
   *  callback threaded down through the driver → ACP client, which
   *  fires on ANY adapter-process traffic (not just ring-buffer
   *  output) — see `SessionDescriptor.lastActivityAt`. No-op when the
   *  id is unknown (session already forgotten). */
  pulseActivity(id: string): void
  /** Every non-archived session, newest `startedAt` first — the daemon's
   *  canonical lister (`session_list`, `GET /sessions`, panels, subtree
   *  scoping). Archived sessions are excluded UNLESS `includeArchived` is
   *  true — the default keeps a housekeeping flag from becoming a second,
   *  silent filter every caller has to know about, while
   *  `{ includeArchived: true }` is there for `session_list`'s own opt-in
   *  and for any subtree/authorization computation (`collectSubtree`) that
   *  needs the FULL parent→child graph to stay connected — a subtree BFS
   *  fed the filtered list would silently orphan the non-archived
   *  descendants of an archived ancestor, since each edge is keyed off the
   *  CHILD's own record. `get()`/`findByIdOrName()` are unaffected by this
   *  flag entirely — a transcript stays directly openable by id no matter
   *  how it's archived. */
  list(opts?: { includeArchived?: boolean; includeCold?: boolean }): SessionDescriptor[]
  /**
   * Lightweight panel projection of `list()` — returns paginated
   * {@link SessionSummary} rows that exclude large resume/transcript/policy
   * context. Same sort order (newest-first), same archived default, with
   * `limit`/`offset` pagination on top. Used by the VS Code Sessions webview
   * so its first paint is bounded even when the daemon holds hundreds of
   * full descriptors.
   */
  listSummaries(opts?: {
    includeArchived?: boolean
    lane?: "agents" | "auto"
    limit?: number
    offset?: number
  }): { summaries: SessionSummary[]; total: number }
  get(id: string): SessionDescriptor | undefined
  /** Membership equivalent to get(), with asynchronous legacy transcript reads. */
  hasSessionForHistory?(id: string): Promise<boolean>
  /** The row `get(id)` returns (hot, then history, then legacy transcript),
   *  WITHOUT refreshing the costly read-time projections: `waitingOn`,
   *  `childrenBusy`, `sandboxAlive`, `watchers`, live modes, queue views may
   *  be absent or stale. Persisted fields (`status`, lineage, retirement) are
   *  current, a lapsed `external` row included, and so are `alive` and
   *  `processAlive`. `get` walks every session to build its cross-session
   *  index, so a pass that looks up many ids uses this. */
  peek(id: string): SessionDescriptor | undefined
  /** Register a live waiter on a session (#session-visibility) — bumps the
   *  ephemeral `watchers` counter surfaced on the descriptor at read time.
   *  Called by `monitorSessionWait` when a `/sessions/:id/wait` long-poll or
   *  `session_monitor` subscription actually blocks. A no-op for an unknown id
   *  is fine (the wait may outlive the row). `detail`, when passed, is held
   *  (by reference) alongside the count and surfaced as
   *  `SessionDescriptor.watcherDetails` — pass the SAME object reference to
   *  the matching {@link decWatchers} call so removal is exact. */
  incWatchers(id: string, detail?: SessionWatcherInfo): void
  /** Balance an {@link incWatchers} when the waiter resolves or times out.
   *  Clamps at 0 and drops the map entry at zero so the counter can't leak.
   *  Pass the same `detail` reference given to `incWatchers` to remove it from
   *  `watcherDetails`; omitted/mismatched detail leaves the count balanced but
   *  the detail list untouched (defensive — should not happen in practice). */
  decWatchers(id: string, detail?: SessionWatcherInfo): void
  /** Archive a TERMINAL-status session (exited/killed/error) — sets
   *  `archived: true` and persists. Pure housekeeping: hides the row from
   *  `list()`'s default view, nothing else. Refuses (throws) a still-alive
   *  session (running/starting) — archiving one would hide it from the
   *  daemon's own default view while it keeps working unattended, which is
   *  a worse foot-gun than the flag is trying to solve. Idempotent: already
   *  archived is a no-op success. Throws when the id is unknown. */
  archiveSession(id: string): SessionDescriptor
  /** Unarchive — the inverse, no status guard (an archived session was
   *  terminal when archived, and archiving never touched daemon state, so
   *  there is nothing to re-validate). Throws only when the id is
   *  unknown. */
  unarchiveSession(id: string): SessionDescriptor
  /** Bulk garbage-collect terminal-status sessions: archive (default,
   *  reversible) or `forget` (drop the descriptor to reclaim sessions.json
   *  space — the native conversation on disk survives + stays importable).
   *  Never touches a live session. `olderThanDays` keeps more-recent ones;
   *  `onlyIds` scopes to an allowlist (an orchestrator subtree). Returns the
   *  affected ids. */
  gcSessions(opts: {
    olderThanDays?: number
    forget?: boolean
    onlyIds?: ReadonlySet<string>
  }): { mode: "archived" | "forgotten"; ids: string[]; count: number }
  /** Drop ONE terminal session's descriptor — the single-row form of
   *  `gcSessions({ forget: true })` (retire as "forgotten", delete, persist).
   *  `"alive"` ⇒ refused (running/starting); `"missing"` ⇒ unknown id. Used
   *  by the on-disk retention pass before it removes the session dir. */
  forgetSession(id: string): "forgotten" | "missing" | "alive"
  /** Move terminal rows a fresh boot would leave cold (per bucket: past the
   *  newest `HISTORY_CAP` ordinary rows and outside every live lineage) from
   *  the hot runtime map to the descriptor-only history tier, once nothing in
   *  memory depends on them (`registry-compaction/terminal-rows.ts`). They stay
   *  readable (`get`, `list({ includeCold })`, `readOutputTail`) and a prompt
   *  or mutation restores them. Runs on a timer; tests pass `nowMs`/`graceMs`. */
  compactTerminalRows(opts?: { nowMs?: number; graceMs?: number }): CompactTerminalRowsResult
  /** On-disk retention sweep (`session-retention.ts`): DELETE terminal
   *  session dirs under `transcriptBaseDir` past their age threshold —
   *  review lanes after `reviewMaxAgeDays` (default 7), everything else only
   *  when `maxAgeDays` is set. Unset options fall back to the registry's
   *  configured `sessionRetention` defaults. Async + batched; never touches
   *  a live, pinned or keepAlive session or an ancestor of a live one. */
  pruneSessionDirs(opts?: SessionRetentionOptions): Promise<SessionRetentionResult>
  /** Adapter-config cache sweep (`adapter-config-retention.ts`): delete the
   *  cache content (session cache manifest paths: pnpm store, opencode
   *  snapshot/tool-output/log) of dead lineages' `~/.agentproto/adapter-config/
   *  <id>/` dirs, keeping what a resume needs. Unset `maxAgeDays` falls back
   *  to the registry's `adapterCacheRetention` default (1 day). */
  pruneAdapterConfigCaches(opts?: AdapterCacheRetentionOptions): Promise<AdapterCacheRetentionResult>
  /** Set or clear a session's user-facing name and/or its `slug`. This is
   *  the write-path behind `PATCH /sessions/:id` and the `session_rename` MCP
   *  verb; the registry honours a `slug` key on `patch`, and those two
   *  surfaces forward it once their schemas carry it (owned by WP-A2 / WP-C1
   *  — this method is the contract they call). Each of
   *  `title`/`label`: a non-empty string sets that field (trimmed, capped to
   *  the derivation's `MAX_LENGTH` by code point); an empty/whitespace-only
   *  string or `null` CLEARS it (the UI reverts to the derived title /
   *  friendly fallback); `undefined` leaves it untouched. `slug` (the
   *  addressable human handle, WP-B1): a non-empty string sets it — slugified,
   *  as written. Any other session already holding that handle, live or
   *  stopped, makes the call throw `SessionSlugTakenError` and apply nothing
   *  (an explicit rename is never bent into `-2`, and never takes a stopped
   *  session's name from it). A string with no
   *  letter or digit throws. An empty string or `null` clears it; `undefined`
   *  leaves it untouched.
   *  Persists via the same `schedulePersist` every descriptor mutation uses,
   *  and emits `session:renamed` so live UIs repaint. `title`/`label` writes
   *  are pure display state; a `slug` write only changes the addressable
   *  handle. Never touches the live agent. Throws when the id is unknown. */
  renameSession(
    id: string,
    patch: { title?: string | null; label?: string | null; slug?: string | null },
  ): SessionDescriptor
  /** Set or clear a session's idle-reaper exemption (the `session_set_keepalive`
   *  MCP verb). `true` flips `SessionDescriptor.keepAlive` on — `isReapable`
   *  (idle-reaper.ts) then never retires this session no matter how idle it
   *  sits; `false` clears it, restoring ordinary reap eligibility. Persists via
   *  the same `schedulePersist` every descriptor mutation uses. Pure display/
   *  policy state — never touches the live agent. Throws when the id is
   *  unknown. */
  setKeepAlive(id: string, keepAlive: boolean): SessionDescriptor
  /** Merge string-valued descriptor meta hints onto an existing session
   *  (`meta` is `Record<string, string>` — values are encoded, e.g. the
   *  JSON-encoded `meta.cloud` mapping from cloud-vendors.ts). Keys already
   *  present are overwritten; other keys are untouched. Persists via the
   *  same `schedulePersist` every descriptor mutation uses. Never touches
   *  the live agent. Throws when the id is unknown. */
  mergeMeta(id: string, patch: Record<string, string>): SessionDescriptor
  /** Record the link to a session's recordings on a server that minted an
   *  AIP-59 sub-session token for it (Bureau, AIP-63 M7). Stores the LINK
   *  only, never a copy. Silently returns undefined when the session is gone
   *  (a mint can land as the row is exiting). */
  setBrowserRecordings(id: string, recordings: { url: string }): SessionDescriptor | undefined
  /** AIP-42 hot role refresh (the `session_role_refresh` MCP verb) — reload
   *  a manifest-spawned session's AGENT.md, re-render it through the SAME
   *  projection the spawn used, and diff against the fingerprint recorded
   *  at spawn (`meta.agentRoleHash`/`agentToolsHash`, agent-role-refresh.ts).
   *  The session must carry `meta.agentManifestPath` (set only by a spawn
   *  that named `agentId`/`agentPath`) — anything else resolves
   *  `{ok:false, code:"not_manifest_spawned"}`.
   *
   *  A changed role is PUSHED into the live session as a `steer`-tier
   *  system notice (busy ⇒ steered into the running turn; idle ⇒ a fresh
   *  turn) and `meta.agentRoleHash` is advanced to the new value — the
   *  session's live behavior and its recorded fingerprint move together.
   *  A changed tool list is only REPORTED (`toolsChanged: true`): stdio MCP
   *  servers are fixed at spawn, so it can't be applied without a restart
   *  (`session_restart`) — `meta.agentToolsHash` is deliberately left at
   *  its old value so a later refresh keeps reporting the drift until an
   *  actual restart re-baselines it. `dryRun: true` computes the diff
   *  without pushing anything or touching `meta`. Never mutates the live
   *  agent's MCP servers or model — those are restart-only axes. */
  refreshAgentRole(
    id: string,
    opts?: { dryRun?: boolean },
  ): Promise<AgentRoleRefreshOutcome>
  /** Opt-in, event-driven auto-refresh: watch a manifest-spawned session's
   *  AGENT.md file (`fs.watch`, debounced — never polls) and call
   *  `refreshAgentRole` on every change. `enabled: false` stops an existing
   *  watch; starting one twice for the same session replaces the first.
   *  Off by default — a session is only watched after an explicit
   *  `session_role_watch` call. Watches are in-memory only (not persisted;
   *  a daemon restart drops them, same as every other live-process-only
   *  watcher in this codebase). Returns false when the session is unknown
   *  or has no `meta.agentManifestPath` to watch. */
  setAgentRoleWatch(id: string, enabled: boolean): boolean
  /** Set or clear a session's pin (the `session_set_pinned` MCP verb /
   *  `POST /sessions/:id/pin`). `true` flips `SessionDescriptor.pinned` on: the
   *  CLI table and the VS Code webview's list sort a pinned session to the
   *  top, and the idle reaper never stops it. Pinning a session that isn't pinned yet APPENDS it to the
   *  end of the pinned group (`pinnedOrder` = max pinned order over the
   *  currently pinned + 1, missing treated as -1); re-pinning an already
   *  pinned session keeps its order. `false` clears the pin and deletes
   *  `pinnedOrder`. Persists via the same `schedulePersist` every
   *  descriptor mutation uses and emits `session:pinned-changed` so a
   *  live UI resorts without waiting for its next snapshot poll. NEVER
   *  touches `keepAlive` or any notification path. Unpinning makes the
   *  session reapable again. Throws when the id is unknown. */
  setPinned(id: string, pinned: boolean): SessionDescriptor
  /** Manually reorder the pinned group (the `session_reorder_pinned` MCP
   *  verb / `POST /sessions/pinned/order`). Every id must exist and be
   *  pinned — throws `reorderPinned: ...` otherwise (duplicates rejected
   *  too). Listed ids get `pinnedOrder` 0..n-1 in the given order; every
   *  other pinned session keeps its relative order and is placed after
   *  (legacy pinned rows with no `pinnedOrder` sort by `startedAt` asc,
   *  then id). Persists via `schedulePersist`, emits
   *  `session:pinned-reordered` on the session event bus, and returns the
   *  pinned descriptors in their new order. */
  reorderPinned(ids: string[]): SessionDescriptor[]
  /** Set (or clear, with `undefined`/[]) the drive-tool caller allowlist
   *  (`SessionDescriptor.allowPromptFrom`) — the "who else can prompt/drive
   *  this session" policy. Caller is responsible for the owner/operator
   *  gate (`agent_set_prompt_policy` checks it). Persists via
   *  `schedulePersist` — the descriptor row is written whole. */
  setPromptPolicy(id: string, allowPromptFrom: string[] | undefined): SessionDescriptor
  /** Lineage handover - record that `toId` TOOK OVER `fromId`'s position in
   *  the spawn tree: `from.succeededBy = toId` and `to.succeeds = fromId`
   *  (both persisted, both already written by the handover itself when it
   *  ran - this method exists so a DECLARATION can be recorded without a
   *  re-parenting, e.g. `agent_start.succeeds` on a spawn whose predecessor
   *  had no live children). Throws when either id is unknown. */
  setLineageSuccessor(fromId: string, toId: string): SessionDescriptor
  /** Restart support: bring back the orchestrator scopes `id` lost when it
   *  died, before a revival starts an adapter on its mount (see
   *  `SessionsRegistryOptions.orchestratorScopes`). Returns a rollback for
   *  a revival that fails. No-op when the hooks are not wired. */
  reinstateOrchestratorScopes(id: string): () => void
  /** Restart support: hand `from`'s orchestrator scopes to its successor
   *  `to`, so the scope keeps verifying, spawns through it are attributed
   *  to `to`, and only `to`'s own exit revokes it. No-op when not wired. */
  transferOrchestratorScopes(from: string, to: string): void
  /** Lineage handover - re-parent a session: `id`'s `parentSessionId`
   *  becomes `newParentId` (the child keeps its own id, transcript and
   *  state; only the lineage pointer moves). This is what makes the
   *  successor the child's OWNER (the drive-tool gate keys on
   *  `parentSessionId`) and what routes the child's `message_parent` to
   *  the successor instead of the retired predecessor. `newParentId`
   *  `undefined` makes the session a ROOT (no parent) - the shape a
   *  successor of a root session takes. The child's `depth` is re-derived
   *  from the new parent. Persists via `schedulePersist`; throws when
   *  the session id is unknown. */
  reassignParent(id: string, newParentId: string | undefined): SessionDescriptor
  /** Emit a `session:lineage-handover` journal entry on the session event
   *  bus - the lineage handover's own audit trail. Daemon-internal. */
  emitLineageHandover(event: import("./event-bus.js").SessionLineageHandoverEvent): void
  /** Stamp (or clear) the operator-assigned `operatorLabel` (see
   *  `SessionDescriptor.operatorLabel`). Called by the `agent_start` handler
   *  for operator spawns, by the restart / continue-fresh carry-forward, and
   *  by the `agent_set_operator_label` MCP tool (`agent-tools.ts`), which
   *  gates session callers with `checkOperatorLabelStamp`. */
  setOperatorLabel(id: string, operatorLabel: string | undefined): SessionDescriptor
  /** Set (or clear) this session's label-addressing policy. */
  setLabelAddressing(id: string, mode: "open" | "tree" | "operator" | undefined): SessionDescriptor
  /** Carry a predecessor's display name onto its restarted / continued-fresh
   *  successor: the derived `title` and the `renamedByUser` flag (what makes
   *  a human-written `label` outrank the title in `sessionDisplayName`).
   *  Without it the successor re-derives its title from the RESUME prompt and
   *  a spawn-style `label` copied by the restart loses to it. Daemon-internal. */
  inheritDisplayName(
    id: string,
    from: { title?: string; label?: string; renamedByUser?: boolean },
  ): SessionDescriptor
  /** Clear a session's SPAWN-time `label` as a PROGRAMMATIC move, not a human
   *  rename: unlike `renameSession` it leaves `renamedByUser` alone and emits
   *  no `session:renamed` (the label hand-over, #3648; see `spawn-label.ts`). */
  clearSpawnLabel(id: string): void
  /** Stamp (or clear, with `operator` undefined) the AIP-46 `operator` and its
   *  `operatorDigest`. Daemon-internal: the restart / continue-fresh
   *  carry-forward copies them from the source row. No request path calls it. */
  setOperator(id: string, operator: string | undefined, operatorDigest?: string, operatorProved?: boolean): SessionDescriptor
  /** Stamp (or clear, with `undefined` or an empty list) the descriptor's
   *  `toolDenyGrants`, and with `inherited` (when given and not empty) ADD it to the
   *  `inheritedToolDenyGrants` the row already has (a union, never a replacement). Daemon-internal: the restart / continue-fresh
   *  carry-forward copies them from the source row. No request path calls it. */
  setToolDenyGrants(id: string, grants: readonly Grant[] | undefined, inherited?: readonly Grant[]): SessionDescriptor
  /** Stamp (or clear) the descriptor's `exposedToolOptIn`. Daemon-internal,
   *  same carry-forward role as {@link setToolDenyGrants}. */
  setExposedToolOptIn(id: string, optIn: readonly string[] | undefined): SessionDescriptor
  /** Record on the session event bus that a drive-tool prompt was accepted
   *  for `id`, and WHO sent it (`caller` = the trusted calling session id,
   *  or the literal `"operator"`). No-op when the registry was constructed
   *  without a `sessionEvents` bus. */
  noteSessionPrompt(id: string, caller: string, queued: boolean): void
  /** Materialize a new artifact (or version of one) into the session's
   *  durable artifact store (`session_artifact_add` MCP verb / `POST
   *  /sessions/:id/artifacts`) — see `session-artifacts.ts`. Emits
   *  `session:artifact-added` on a real (non-deduped) write. Throws when
   *  the id is unknown. */
  addSessionArtifact(id: string, input: AddSessionArtifactInput): ArtifactRecord
  /** Current-state fold of the session's artifact store — every key's
   *  version history, most-recently-updated first. Empty array for a
   *  known session with no artifacts yet. Throws when the id is unknown. */
  listSessionArtifacts(id: string): ArtifactRecord[]
  /** One artifact version's metadata plus its bounded file content (single-
   *  file kinds only — a "site" version's content is browsed via the raw-
   *  serve HTTP route instead). Undefined when the key/version doesn't
   *  exist. Throws when the session id is unknown. */
  getSessionArtifact(
    id: string,
    key: string,
    opts?: { version?: number; maxBytes?: number },
  ): GetSessionArtifactResult | undefined
  /** Set or clear an artifact's pin (`session_artifact_pin` MCP verb /
   *  `POST /sessions/:id/artifacts/:key/pin`). Emits
   *  `session:artifact-pinned-changed`. Undefined when the key doesn't
   *  exist. Throws when the session id is unknown. */
  setArtifactPinned(id: string, key: string, pinned: boolean): ArtifactRecord | undefined
  /**
   * Manually override `awaitingInput`/`awaitingQuestion` (the
   * `session_flag_status` MCP verb) — the ONE write path for this pair
   * besides the internal heuristic (`deriveHeuristicQuestion`) and a
   * driver-reported `agent-prompt`, both of which only ever run inside a
   * live turn. Lets a human, another agent, or the session watchdog correct
   * a missed real question (`awaitingInput:true`, optionally attaching
   * `question`) or clear a false positive (`awaitingInput:false`).
   * `awaitingInput:false` ALWAYS clears `awaitingQuestion` too, regardless
   * of what `question` was passed — a question cannot outlive its
   * awaiting-input flag. When `question` is given alongside `true`, it's
   * stored as `{ text: question, source: "structured" }` (an explicit
   * override is at least as authoritative as a driver-reported prompt).
   * Guard mirrors the INVERSE of `archiveSession`'s: only a LIVE session
   * (running/starting) may be flagged — a terminal session has no turn left
   * to be "awaiting" anything, so correcting it there would be fiction with
   * nothing downstream (`session_monitor`, the webhook notifier) to observe
   * it. Persists via `schedulePersist` and emits
   * `session:awaiting-input-flagged` (carrying the required `reason`) so
   * the correction is visible via `session_events_poll` same as every other
   * lifecycle event. Cleared automatically like any other awaiting-input
   * signal on the session's next prompt/turn start. Throws when the id is
   * unknown or the session is terminal.
   */
  flagAwaitingInput(
    id: string,
    patch: { awaitingInput: boolean; question?: string; reason: string },
  ): SessionDescriptor
  /** Subscribe to a session's output. Returns an unsubscribe fn.
   *  Initial backfill: synchronously invokes `onLine` once for each
   *  line currently in the ring buffer so attaches show context. */
  attach(
    id: string,
    onLine: (line: string, stream: "stdout" | "stderr") => void
  ): (() => void) | null
  /** Append a `kind: "mcp_app_tool_call"` record (an MCP App iframe's
   *  `tools/call`, proxied by `mcp_app_tool_call`) to the session's
   *  events.jsonl through the same seq-numbered writer the session's own
   *  events use. No-op-safe for an unknown id (the writer creates the dir). */
  recordMcpAppToolCall(sessionId: string, record: McpAppToolCallRecord): void
  /** Tool name the transcript recorded for `toolCallId` (the latest
   *  non-empty `toolName` across its `tool-call` records), or undefined
   *  when the id isn't in the session's events.jsonl. */
  findToolCallName(sessionId: string, toolCallId: string): Promise<string | undefined>
  /** Subscribe to a session's structured events.jsonl records as they're
   *  written — the live-push half of `GET /sessions/:id/events/stream`'s
   *  replay-then-subscribe handoff. Thin passthrough to the transcript
   *  writer's own `subscribe` (see transcript-writer.ts for the exactly-
   *  once contract this enables); no backfill, no existence check — a
   *  session id with no writer state simply never calls back. Returns an
   *  unsubscribe fn. */
  subscribeToRecords(
    id: string,
    onRecord: (record: Record<string, unknown>) => void
  ): () => void
  /** Subscribe to a PTY session's byte stream. Returns a control
   *  handle (write/resize/detach) and null when the session is
   *  missing or not a PTY kind. Replays the ring buffer
   *  synchronously before live frames start. Initial `cols`/`rows`
   *  are required so the registry can compute min-size across
   *  subscribers; recompute on every `resize` call. */
  attachPty(
    id: string,
    initial: { cols: number; rows: number },
    /** `carriesQueries`: the chunk holds terminal queries this subscriber
     *  is the one expected to answer; a transport must not drop it (the
     *  child would wait for a reply that never comes). */
    onData: (chunk: Buffer, info?: { carriesQueries: boolean }) => void,
    onExit: (event: { exitCode: number; signal?: number }) => void,
    /** `answersQueries` (default true): this client is a terminal that
     *  replies to the queries the child sends. The most recently attached
     *  such client receives them and answers; the others receive the
     *  output without them. Pass false for a client that never answers
     *  (a recorder, a viewer without a terminal emulator). */
    options?: { answersQueries?: boolean }
  ): {
    write(data: string): void
    resize(cols: number, rows: number): void
    detach(): void
  } | null
  /** Find a session by exact id OR exact name match. Returns the
   *  descriptor or undefined. Used by HTTP/MCP routes so callers
   *  can refer to "claude-main" instead of "sess_a3f8c1b2". */
  findByIdOrName(query: string): SessionDescriptor | undefined
  /** Write a chunk of text to a PTY session's stdin. Returns true
   *  on success, false when the session is missing or not a PTY.
   *  Single-shot variant of attachPty().write — useful for MCP
   *  tools that drive a session through tool calls. */
  writeTerminalInput(id: string, data: string): boolean
  /** Last observed bracketed-paste mode for a PTY session, tracked from
   *  the PTY's OUTPUT stream (see `scanBracketedPaste`). `"unknown"` for
   *  a missing/non-PTY session or one that hasn't emitted either
   *  `\x1b[?2004h`/`\x1b[?2004l` sequence yet. */
  getBracketedPasteMode(id: string): BracketedPasteMode
  /** Snapshot the recent PTY byte buffer as one Buffer. Newest
   *  bytes at the end; `lastBytes` caps the returned size from the
   *  tail. Returns null when the session is missing or not a PTY. */
  readTerminalOutput(id: string, lastBytes?: number): Buffer | null
  /** Last `lastN` output lines for an agent-cli/command row. Serves the
   *  live ring while the row still has one; a finished row's rings are
   *  cleared at exit, so it falls back to the last assistant text kept on
   *  the runtime and then to the bounded transcript tail on disk. Returns
   *  `[]` for a missing session or a row with no recoverable text. */
  readOutputTail(id: string, lastN: number): string[]
  /** SIGTERM the underlying child + close the agent protocol session.
   *  `reason`, when given, is stamped onto `SessionDescriptor.endedReason`
   *  (see {@link SessionEndReason}) — pass it from every call site that
   *  knows WHY it's killing this session (an operator's explicit stop, a
   *  supervisor tearing down its own judge session, …) rather than leaving
   *  the row's cause of death unlabeled. Omitted preserves today's
   *  behaviour: no `endedReason` is stamped by this call (the row may
   *  already carry one from elsewhere, e.g. a prior `reapIdle`/`markCrashed`
   *  — moot in practice since both already refuse a non-"running" row before
   *  `kill()` would ever run on it).
   *
   *  A row that's ALREADY terminal (exited/killed/error) normally makes this
   *  a no-op refusal (`false`) — EXCEPT `reason: "operator-completed"`,
   *  which is instead treated as "mark as completed": the persisted
   *  outcome's `termination.reason` is idempotently relabeled to
   *  `"operator-completed"` (the true original mechanism preserved in
   *  `termination.previousReason`) and this returns `true`. Every other
   *  reason (including `"operator-stopped"` or none) on a terminal row
   *  stays the plain no-op.
   *
   *  `outcome` (optional) stamps a Level-2 declared outcome on the row —
   *  the verdict plus the structured {@link OutcomeDetail} (reason /
   *  question / errorKind / nextStep / by) — after the termination fields
   *  are set, exactly like `closeWithOutcome`. On a row that is ALREADY
   *  terminal and given NO `reason`, it labels the existing outcome only
   *  (liveness, `endedReason` and retirement are untouched) and returns
   *  `true`; that is how a finished-but-unlabeled row gets a manual
   *  failed/done/abandoned label. */
  kill(id: string, signal?: NodeJS.Signals, reason?: SessionEndReason, outcome?: StopOutcomeInput): boolean
  /** Close a LIVE agent-cli session with a Level 2 (judged/declared) outcome
   *  — the primitive the session steward (FIX-9A/9B) drives once a wrap-up
   *  plan (`planSessionWrapup`, `session-wrapup.ts`) puts a session in the
   *  `close`/`stuck` class, or a judge agent reaches a verdict on a `judge`
   *  one. Verdict `"done"` or `"abandoned"` actually closes: terminates the
   *  same graceful way `kill()` does, tags `endedReason: "steward-completed"`
   *  (`"done"`) or `"steward-abandoned"` (`"abandoned"`), and — like
   *  `reapIdle`, unlike a plain `kill()` — CLEARS the in-memory
   *  `agentSession` binding so the row stays lazy-resumable in place. The
   *  recorded outcome's `source`/`verdict`/`judgedBy`/`note` are stamped onto
   *  the row's `SessionOutcome` (see `session-outcome.ts`) on top of what
   *  `deriveSessionOutcome` would otherwise compute (last assistant message,
   *  PRs, cost) — a declared close still shows what the session actually
   *  produced. Verdict `"blocked"` or `"needs-input"` is NOT a completion —
   *  nothing is terminated; the verdict is recorded as
   *  `SessionDescriptor.wrapupFlag` instead, and the session is left exactly
   *  as alive as it was.
   *
   *  Refuses (returns false, no-op) a session that is not a live
   *  (`running`/`starting`) agent-cli row, or that AT THE MOMENT OF THE CALL
   *  is `busy`/`awaitingInput`/`awaitingPermission` or has a background task
   *  outstanding (`pendingBgTasks`/`backgroundTasks`) — a plan computed
   *  moments earlier can be stale; this is the re-check that keeps an
   *  autonomous close from ever landing on a session that just picked up a
   *  turn, asked a question, or still has something in flight. Applies to
   *  BOTH branches (close and flag-only) — a stale plan is refused either
   *  way, never silently acted on. */
  closeWithOutcome(id: string, input: CloseWithOutcomeInput): boolean
  /** Record an operator/judge resolution on a row that has ALREADY ended —
   *  the terminal twin of {@link closeWithOutcome}, and the engine behind
   *  `session_mark_completed` on a dead session (a sandbox box that hit its
   *  time cap after its work was already pushed, a crashed child whose PR
   *  had already merged). It NEVER revives anything and NEVER rewrites the
   *  termination axis: `status`, `endedReason`, `endedAt` and `exitCode`
   *  stay exactly as the death left them, and no process is signalled. All
   *  it does is stamp the SAME Level-2 fields a live close writes
   *  (`source`/`verdict`/`judgedBy`/`summary`/`note` + the structured
   *  `OutcomeDetail`) onto the row's `SessionOutcome`, so list / recap / UI
   *  badges derived from `outcome` (`isOutcomeCompleted`) show the row as
   *  completed instead of failed. `verdict: "done"` additionally relabels
   *  `outcome.termination.reason` to `"operator-completed"` (the true death
   *  mechanism preserved in `previousReason`) and retires the row, matching
   *  the UI's "Mark as completed" affordance (`kill(id, …,
   *  "operator-completed")` on a terminal row) exactly.
   *
   *  Refuses (returns false, no-op): an unknown id, a non-agent-cli row, a
   *  row that is still live (`running`/`starting` — that is `closeWithOutcome`'s
   *  half of the contract), and the `"blocked"`/`"needs-input"` verdicts,
   *  which are not completions and need a live row to wait on. Returns true
   *  iff a resolution was recorded. */
  resolveOutcome(id: string, input: CloseWithOutcomeInput): boolean
  /** Retire a long-idle agent-cli session to free its adapter process — the
   *  primitive the idle-session reaper (`runIdleReapPass`, PR-6) drives on a
   *  periodic sweep. Terminates the underlying adapter/child the SAME graceful
   *  way `kill()` does (agentSession.close() + SIGTERM), flips the row to
   *  `killed` with `endedReason: "idle-reaped"`, and — unlike `kill()`, which
   *  leaves the closed binding referenced — CLEARS the in-memory agentSession
   *  binding so the row is immediately lazy-resumable: a later prompt revives
   *  it in place through `maybeResumeAgent` (adapterSessionId/cwd are left
   *  intact). Emits `session:reaped` (naming the reaper) alongside the usual
   *  `session:exited` (carrying `reason: "idle-reaped"`). The row and its
   *  transcript are NOT deleted.
   *
   *  Purely mechanical: the caller (the sweep) owns the idle/threshold/
   *  never-reap policy. This method only guards the two invariants a reap must
   *  never violate — it refuses (returns false, no-op) a session that is not a
   *  live (`running`) agent-cli row (so a PTY/command/terminal or an
   *  already-terminal row is never touched). `idleMs` is stamped onto the
   *  emitted `session:reaped` event for observability. `endedReason` defaults
   *  to `"idle-reaped"`; the host guard passes `"guard-reaped"` so its periodic
   *  reaps are distinguishable. `opts.allowWorking` (the memory guard's critical
   *  stage only) lets a mid-turn / waiting row be stopped the same resumable way. Returns true iff a row was actually reaped. */
  reapIdle(id: string, idleMs?: number, endedReason?: SessionEndReason, opts?: { allowWorking?: boolean }): boolean
  /** Flip a LIVE agent-cli row whose adapter OS process is gone to
   *  `status:"error"`/`endedReason:"crashed"` — the primitive the crash-detect
   *  sweep (`runCrashDetectPass`) drives on a periodic sweep. Unlike
   *  `reapIdle`, this is discovering a death that already happened (no exit
   *  event was ever emitted for it), not initiating one — so it never signals
   *  the process, it just reconciles the descriptor to match reality: sets
   *  `endedAt`/`crashedAt`/`lastError` (a short string naming the pid),
   *  appends a `[crashed] …` stderr line, and — same as `reapIdle` — CLEARS
   *  the in-memory `agentSession` binding so the row stays lazy-resumable
   *  (adapterSessionId/cwd left intact). Emits the usual `session:exited`
   *  (carrying `reason: "crashed"`). The row and its transcript are NOT
   *  deleted.
   *
   *  Purely mechanical: the caller (the sweep) owns the liveness-probe
   *  policy. This method only guards the invariant a crash-mark must never
   *  violate — it refuses (returns false, no-op) a session that is not a
   *  live (`running`) agent-cli row, so it is idempotent and safe to call on
   *  an already-terminal or non-agent-cli row. Returns true iff a row was
   *  actually marked crashed.
   *
   *  `reason` names WHICH death was discovered, and is the only thing that
   *  differs between the sweep's two grounds. Omitted ⇒ `"process-gone"`,
   *  the original pid-probe wording ("adapter process gone (pid N) — session
   *  crashed"). `"transport-closed"` is the case a pid probe cannot see: the
   *  wrapper process is still alive but its ACP stream ended, so the row
   *  would otherwise sit `running`/`alive` forever while every prompt
   *  rejects with "ACP connection closed". Only the `lastError`/banner text
   *  changes — every other effect (status, endedReason, cleared binding,
   *  `session:exited`) is identical, because in both cases the session is
   *  equally dead and equally resumable. */
  markCrashed(id: string, reason?: SessionCrashReason): boolean
  /** Flip a LIVE agent-cli sandbox row whose BOX reached its lifetime
   *  deadline while idle to `status:"exited"`/`endedReason:"sandbox-expired"`
   *  — the clean end for an expected box expiry (work already
   *  checkpointed/delivered). Same cleanup shape as `markCrashed` (usage
   *  recap, binding cleared, lazy-resumable, `session:exited`), but never
   *  crash-classified: no `crashedAt`, and `restart-scheduler.ts` policies
   *  (`crashed`/`error`/`sandbox-gone`) never match an exited row. `detail`
   *  is stamped as the row's `lastError` / `[sandbox-expired]` banner.
   *  Returns false (no-op) for anything but a live agent-cli row. */
  markSandboxExpired(id: string, detail: string): boolean
  /** Flip a LIVE, mid-turn agent-cli row to `stalledSinceMs:<ts>` — the
   *  primitive the turn-liveness watchdog (`runStallWatchdogPass`) drives on
   *  a periodic sweep when a turn's adapter stream has gone silent past the
   *  threshold. Unlike `markCrashed`/`reapIdle`, this NEVER changes `status`,
   *  kills anything, or clears the live binding — it's a pure signal
   *  (detection + surfacing only), so the session stays exactly as running
   *  as it was. Emits `session:stalled`.
   *
   *  Purely mechanical: the caller (the sweep) owns the silence/threshold
   *  policy. This method only guards the invariants a stall-mark must never
   *  violate — it refuses (returns false, no-op) a row that isn't a live
   *  (`running`) agent-cli session, isn't currently `busy` (mid-turn), is
   *  legitimately `blockedOn` a subagent/command, has a tool call in
   *  flight (`activeToolCalls` non-empty — a long `pnpm install` is
   *  expected silence, a `tool-call:` phase, never a stall), or is already flagged
   *  stalled (idempotent — the sweep's own candidate filter already excludes
   *  these, this is the second line of defense for any other caller).
   *  Returns true iff the row was actually flagged. */
  markStalled(id: string, stalledSinceMs: number): boolean
  /** Clear a row's `stalledSinceMs` flag — called the instant ANY activity
   *  disproves the stall claim: `pulseActivity` (new adapter traffic), the
   *  next turn's start, and the turn's own `finally` (busy flips false, so
   *  "mid-turn and silent" no longer holds either way). Emits
   *  `session:stall-cleared` — but ONLY when the row was actually flagged;
   *  a session that was never stalled clearing on every turn boundary would
   *  spam the bus with a no-op event on every single turn. Returns true iff
   *  a flag was actually cleared; false (no-op, no event) for an unknown id
   *  or a row that wasn't flagged. */
  clearStalled(id: string): boolean
  /** Whether an in-place resume is currently IN FLIGHT for this session
   *  (`rt.resumePromise` set) — the restart-scheduler's periodic sweep
   *  (`runRestartSweepPass`, PR-2) consults this to skip a row a concurrent
   *  prompt or an overlapping tick is already reviving, rather than piling
   *  on a redundant call. Returns false for an unknown id. */
  isResuming(id: string): boolean
  /** Proactively drive the SAME in-place resume path lazy resume-on-prompt
   *  uses (`maybeResumeAgent`) for a row the restart-scheduler (PR-2) decided
   *  is due — the sweep-side half of "reuse in-place resume, don't
   *  reinvent". Emits `session:resumed` with `resumedFrom: "restarted"` on
   *  success (distinct from the lazy path's `"daemon-restart"`). A resume
   *  that fails (adapter refuses, `ResumeDisabledError` once
   *  `MAX_RESUME_ATTEMPTS` is burned) is swallowed here — not re-thrown —
   *  since the sweep drives many rows per tick and one bad row must never
   *  abort the rest; the row simply stays dead until its next
   *  `session:exited`-triggered re-schedule. Returns true iff the session is
   *  live (`agentSession` bound) afterward; false for an unknown id or a
   *  resume that didn't take. `renewCostCap`: see `cost-cap.ts`. */
  triggerResume(id: string, opts?: { force?: boolean; renewCostCap?: boolean }): Promise<boolean>
  /** Execute the restart-scheduler's "box is gone" schedule for a dead box
   *  session — the FRESH-BOX move `session_restart` takes (`restartAgentSession`
   *  → `spawnOnFreshBox`), never an in-place revival. Driven by the sweep for
   *  a row whose `nextRestartFreshBox` was stamped with its `nextRestartAt`.
   *  Delegates to the gateway-wired `restartSandboxGone` hook; when the hook
   *  reports a blocker (no workspace remote, no wiring, the move threw) this
   *  consumes the schedule and stamps exactly one `[sandbox-gone]` notice on
   *  the row instead of retrying. On success the superseded row's schedule is
   *  consumed and its rolling restart window (`restartAttempts`/
   *  `recentRestartAts`/`lastRestartAt`) is carried onto the fresh descriptor
   *  so the `maxRetries`/`windowMs` crash-loop cap keeps counting across
   *  moves. Returns true iff a fresh descriptor was minted. */
  triggerSandboxGoneRestart(id: string): Promise<boolean>
  /** Stamp a row as deliberately retired (`retiredAt`, optionally `continuedTo`)
   *  and notify `onSessionRetired` listeners. Idempotent. Unknown id → undefined. */
  markRetired(
    id: string,
    opts?: { continuedTo?: string; cause?: SessionRetiredCause }
  ): SessionDescriptor | undefined
  /** Subscribe to retirement (kill-with-deliberate-reason, steward close,
   *  archive, gc, continuation/superseding restart). Returns an unsubscribe. */
  onSessionRetired(listener: (ev: SessionRetiredEvent) => void): () => void
  /** Stamp a restart-scheduler (PR-2) schedule onto a row: the next sweep
   *  landing time plus the rolling-window bookkeeping (`restartAttempts`/
   *  `recentRestartAts`/`lastRestartAt`) the crash-loop cap reads on the
   *  NEXT `session:exited` for this row. Purely mechanical — the caller
   *  (the scheduler's event handler) owns the backoff/window-cap policy via
   *  `evaluateRestartDecision`. Returns false (no-op) for an unknown id. */
  applyRestartSchedule(
    id: string,
    update: {
      nextRestartAt: string
      restartAttempts: number
      recentRestartAts: string[]
      lastRestartAt: string
      /** True when the scheduled restart is a fresh-box move rather than an
       *  in-place resume — persisted as `nextRestartFreshBox`. */
      freshBox?: boolean
    },
  ): boolean
  /** Terminally abandon the restart-scheduler's (PR-2) crash-loop for a row:
   *  clears any pending `nextRestartAt` (so the sweep never picks it back
   *  up) and stamps a `[crash-loop] …` line into both the ring buffer and
   *  the durable transcript — the human-visible "gave up" signal `markCrashed`'s
   *  `[crashed]` banner mirrors. `restartAttempts`/`recentRestartAts` are
   *  left in place (only a healthy turn-end clears those) so the rolling
   *  window keeps aging out naturally rather than being wiped by the
   *  give-up itself. Returns false (no-op) for an unknown id. */
  giveUpRestart(id: string, message: string): boolean
  /** Write the turn-retry controller's (`turn-retry.ts`) bookkeeping onto a
   *  row: each key present in `patch` is set, or deleted when `null`; absent
   *  keys are left alone. Purely mechanical — the controller owns the policy.
   *  Returns false (no-op) for an unknown id. */
  patchTurnRetry(
    id: string,
    patch: {
      turnRetryAttempts?: number | null
      turnMigrations?: number | null
      lastTurnRetryAt?: string | null
      nextTurnRetryAt?: string | null
      fallbackStep?: number | null
      fallbackBase?: SessionDescriptor["fallbackBase"] | null
    },
  ): boolean
  /** Record a daemon-authored DISPLAY-ONLY notice into an agent-cli
   *  session's transcript — the same `kind: "notice"` event `markCrashed`/
   *  `giveUpRestart`/`interruptInFlightTurn` already stamp on their own
   *  teardown/interrupt paths (see transcript-writer.ts's "notice" case),
   *  exposed generically for a caller with just a session id, no `rt`
   *  in hand. Appends to `events.jsonl` (so `session_story`/`live_session`
   *  render it as a system message) and the ring buffer — nothing else:
   *  it does NOT touch `promptQueue`, the inbox, or `busy`, so it can never
   *  enqueue a prompt, wake an idle session into a turn, or interrupt a busy
   *  one. Returns false (no-op) for an unknown id or a non-`agent-cli`
   *  session. `stream` picks the ring-buffer line's stream (default
   *  `"stdout"`); pass `"stderr"` for an `[error]` line. */
  recordNotice(id: string, text: string, stream?: "stdout" | "stderr"): boolean
  /** Stamp a sandbox session's teardown delivery outcome onto its descriptor
   *  and transcript (`notice`). Returns false for an unknown id or a
   *  non-`agent-cli` session. */
  recordSandboxDelivery(id: string, record: SandboxDeliveryRecord, notice: string): boolean
  /**
   * Stamp a periodic checkpoint of a sandbox session's work branch
   * (`sandbox-delivery.ts`'s checkpoint mode) onto the descriptor. Unlike
   * {@link recordSandboxDelivery} the session is still live: the transcript
   * writer stays open, and a checkpoint that changed nothing writes no notice.
   */
  recordSandboxCheckpoint(id: string, record: SandboxDeliveryRecord, notice: string): boolean
  /**
   * Replace a box session's delivery target — the turn-end safety net found
   * the agent on a different `wt/` branch than the one recorded. No notice,
   * no transcript write: it only updates the field a restart reads. Returns
   * false for an unknown id or a non-`agent-cli` session.
   */
  setSandboxDeliveryTarget(id: string, target: SandboxDeliveryTarget): boolean
  /** Stamp the `placement` record of a ladder spawn on the session's
   *  descriptor. Returns the updated descriptor, or undefined for an unknown
   *  id. Daemon-internal: only the spawn path calls it. */
  recordPlacement(id: string, placement: SessionPlacement): SessionDescriptor | undefined
  /**
   * BOOTSTRAP P7b — append pre-shaped MIRROR records (from
   * `device-mirror.ts`) into an agent-cli session's durable transcript.
   * Each record already carries its own `kind` + `origin: "device"` +
   * `hostSeq` fields; this assigns the controller-local `seq`/`ts` the
   * session's own writer would (`recordMirrorEvents`), in file order.
   * Deliberately BYPASSES `recordEvent`'s kind/coalescing logic — a mirror
   * replay must be byte-faithful to what was computed, never re-shaped or
   * debounced. Returns the number of records written; 0 for an unknown id,
   * a non-`agent-cli` session, or a session that is not device-mirrored at
   * all (the caller checked, but double-checks here to keep a local session's
   * transcript mirror-free even on a stale caller).
   */
  appendDeviceMirrorRecords(
    id: string,
    records: readonly Record<string, unknown>[],
  ): number
  /**
   * Scan the same transcript `appendDeviceMirrorRecords` writes, computed
   * against the registry's OWN transcript base dir (the mirror reader
   * `device-mirror.ts` must never re-derive the path). Returns the mirror
   * cursor (max `hostSeq` among `origin: "device"` records — 0 when this
   * session has never been mirrored) and the ordered controller-local
   * user-prompt texts (kind `user-prompt`, NOT device-tagged) the seed walk
   * matches against the host transcript. File absent/empty ⇒ all empty.
   */
  scanDeviceMirrorState(id: string): {
    cursor: number
    localPromptTexts: readonly string[]
  }
  /** List permission requests currently parked in the pending-permissions
   *  inbox across all permission-hold sessions, newest last. Optionally
   *  filtered to one session. */
  listPendingPermissions(filter?: { sessionId?: string }): PendingPermission[]
  /** Resolve a parked permission by id — maps the decision (or explicit
   *  optionId) to one of the offered options, resolves the held driver RPC,
   *  clears the session's awaiting-permission state, and emits
   *  `session:permission-resolved`. */
  respondPermission(
    id: string,
    input: PermissionRespondInput,
  ): Promise<PermissionRespondResult>
  /** Stop tracking a session. A still-live session is torn down through
   *  `kill` first (same teardown as `agent_kill`), so forgetting never
   *  orphans a running process tree. */
  forget(id: string): boolean
  /** Await every best-effort fire-and-forget per-session write currently in
   *  flight — the `CommandLogEntry` → `ToolCallRecord` chain `recordCommand`
   *  kicks off, and the transcript-stream closes `forget()`/`shutdown()`
   *  start. Resolves once they've all settled (success
   *  or swallowed failure), and immediately when nothing is pending. A live
   *  daemon never needs this (it doesn't remove the transcript base dir out
   *  from under an in-flight write); a test that tears that dir down right
   *  after a `command_execute` MUST drain first or race the removal
   *  (ENOTEMPTY on the parent rmdir, or ENOENT in the writer). `shutdown()`
   *  is sync (it runs from `process.on("exit")`) so it can't await these —
   *  this is the async escape hatch for callers that can. */
  settlePendingWrites(): Promise<void>
  /**
   * Graceful-shutdown step for sandbox sessions: detach every attached
   * provider-box session (close the connection only — the box and its agent
   * session keep running), persist the re-attach record, and ask each box to
   * extend its lifetime past the restart gap. Await it BEFORE `shutdown()`;
   * `shutdown()` alone detaches too, but synchronously and without the
   * lifetime extension. Idempotent.
   */
  detachSandboxSessions(): Promise<{ detached: number }>
  /**
   * `session_restart` of a sandbox session: cut this row's proxy loose from
   * its box WITHOUT touching the box or its agent session — the connection
   * and the proxy's timers are dropped, and the proxy's later `close()` (from
   * `kill()`) becomes a no-op, so closing the row can no longer tear down the
   * box its replacement now runs in. Unlike a shutdown detach, the row is NOT
   * marked for the boot reattach pass. Returns the box-side session id the
   * proxy was driving, when it had one to give; undefined for a row with no
   * live detachable proxy (already closed, unbound, device-paired, local).
   */
  releaseSandboxSession(id: string): string | undefined
  /** Rows a previous daemon process detached (or crashed holding) that the
   *  boot reattach pass has not resolved yet. */
  sandboxReattachCandidates(): SessionDescriptor[]
  /** Resolve one re-attach candidate — see {@link SandboxReattachResult}. */
  finishSandboxReattach(id: string, result: SandboxReattachResult): SandboxReattachOutcome
  /** Record how many detached-at-boot rows belong to a workspace bucket this
   *  daemon does not serve. Those rows are left untouched for the daemon that
   *  does serve them, and excluded from `pending` — see
   *  {@link SandboxSessionStats.reattach}. */
  noteSandboxReattachUnserved(count: number): void
  /** Live + restart bookkeeping for `/health` and `daemon_health`. */
  sandboxSessionStats(): SandboxSessionStats
  /** Daemon-health warnings raised by message delivery (one per receiver):
   *  a bypassPermissions Claude Code session was messaged while its
   *  `crossSessionInbound` setting would make it hold the wake. */
  wakeWarnings(): readonly WakeWarning[]
  /** Record that a checkpoint was just written for a live session (the
   *  checkpoint route, the `session_checkpoint` tool), so a native
   *  compaction right after it is reported as guarded. No-op for an
   *  unknown id. With `before`, also writes the same notice line a daemon
   *  `/compact` writes (`[context] checkpoint <id> written to <path> before
   *  <before>`) to the session output and its transcript. */
  noteCheckpointWritten(
    sessionId: string,
    notice?: { checkpointId: string; checkpointPath: string; before: string },
  ): void
  /** Stop persisting + close all sessions. Killed children are not
   *  awaited — the daemon shutdown loop handles process tree teardown. */
  shutdown(): void
}
