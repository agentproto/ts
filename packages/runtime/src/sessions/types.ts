/**
 * Type contract of the sessions registry (`../sessions.ts`): the registry
 * interface, its inputs and results, and the shapes it records. Types only,
 * so importing it never pulls the registry implementation in.
 * `../sessions.ts` re-exports everything here.
 */

import type { CostCapFields } from "./cost-cap.js"
import type { SessionToolRestrictions } from "../tools/session-restrictions/types.js"
import type {
  AcpMcpServer,
  AcpPermissionResolution,
  AgentPromptAnswers,
  AgentPromptQuestion,
} from "@agentproto/acp"
import type { AgentManifestRefError } from "../spawn/agent-manifest.js"
import type { AgentStreamEvent } from "./stream-event.js"
import type { AuthMethod, ContextProfile, EffortLevel, Posture, RouteSpec } from "../config/session-config.js"
import type { ChildProcess } from "node:child_process"
import type { ClerkHookConfig } from "@agentproto/clerk"
import type { CostBudget } from "@agentproto/auth"
import type { Grant } from "@agentproto/policy"
import type { HookCapabilityView } from "@agentproto/provider-kit"
import type { MessageDeliveryVia } from "../messaging/session-message.js"
import type { ModelPolicy } from "../model-policy.js"
import type { OutcomeDetail, StopOutcome } from "../lifecycle/outcome.js"
import type { PostureEnforcement } from "../canonical-posture.js"
import type { ResolvedContextContinuityPolicy } from "../lifecycle/context-continuity.js"
import type { ResolvedSessionSkill } from "../skill-imports.js"
import type { RestartPolicy } from "../lifecycle/resume.js"
import type { SandboxCheckpointConfig, SandboxDeliveryTarget } from "../sandbox/delivery.js"
import type { SandboxProviderChoice } from "@agentproto/sandbox"
import type { SessionAppServeInfo } from "../sandbox/app-serve.js"
import type { SessionConfigOption, SessionMode } from "@agentproto/acp/client"
import type { SessionDescriptor } from "./descriptor.js"
import type { SessionKind, SessionStatus } from "./errors.js"
import type { TurnRetryPolicy } from "../lifecycle/turn-retry-policy.js"
import type { UsageReadResult } from "../accounts/usage.js"
import type { WorktreeProvisionPhase } from "../git/isolation.js"

// The registry interface and the session types declared next to their logic,
// re-exported so the whole type contract has one import path.
export type { SessionsRegistry } from "./registry-interface.js"
export type { AgentStreamEvent } from "./stream-event.js"
export type { SessionCurrentPhase, SessionKind, SessionStatus } from "./errors.js"
export type {
  DigestEntry,
  EnqueuePromptResult,
  PendingPromptSweepSummary,
  PendingPromptView,
  PromptDelivery,
  PromptTicketEvent,
  PromptTicketState,
  QueuedDigest,
  QueuedPrompt,
  QueuedPromptView,
  SendMessageResult,
  WaitForMessagesResult,
} from "./prompt-queue.js"
export type { SessionDescriptor } from "./descriptor.js"
export type { SessionSummary } from "./summary.js"
export type { BracketedPasteMode, BracketedPasteScanState } from "./terminal-output.js"
export type {
  EagerResumeFailReason,
  EagerResumeOutcome,
  EagerResumeSkipReason,
  RestartPolicy,
  SessionCrashReason,
  SessionRetiredCause,
  SessionRetiredEvent,
} from "../lifecycle/resume.js"

/**
 * Minimal shape we need from a driver-agent-cli session — kept as a
 * structural type so the runtime package doesn't take a hard
 * dependency on @agentproto/driver-agent-cli (the http-server route
 * imports it and passes the constructed session in).
 */
export interface AgentSessionLike {
  sessionId: string
  /** OS-level process id of the spawned child, when the driver owns a
   *  real subprocess. Mirrored onto `SessionDescriptor.pid` at
   *  `spawnAgent` time so `processAlive` can be computed without
   *  adapter-specific forensics. Undefined for drivers that don't
   *  expose a process (e.g. a future non-subprocess transport). */
  pid?: number
  /** Whether the driver's transport to the adapter is still usable, read
   *  fresh at call time — mirrors `@agentproto/driver-agent-cli`'s
   *  `AgentCliRuntimeSession.isConnected` without importing it (same
   *  driver-decoupled structural-mirror reasoning as `setModel` below).
   *
   *  The liveness axis `pid` can't cover: an ACP wrapper process commonly
   *  survives its own JSON-RPC stream, so `processAlive` says "alive" while
   *  every RPC rejects with "ACP connection closed". Projected onto
   *  `SessionDescriptor.adapterConnected` at read time and read by the
   *  crash-detect sweep.
   *
   *  Optional, and `true`-by-absence on purpose: a sandbox proxy or a
   *  print-arm session has no long-lived connection to lose, so only an
   *  explicit `false` is evidence of death. */
  isConnected?(): boolean
  /** Subscribe to transport death — the push half of the axis `isConnected`
   *  polls. Fires at most once, and SYNCHRONOUSLY if the transport is
   *  already gone when the listener is attached, which is what lets the
   *  registry wire this up at bind time without racing a connection that
   *  died during spawn.
   *
   *  It fires on an ORDERLY teardown too (the host's own `close()` aborts
   *  the same signal). The registry's listener is safe against that by
   *  construction: it routes into `markCrashed`, which refuses any row that
   *  isn't still `running` — and `kill()`/`reapIdle` both flip `status`
   *  before they close the connection.
   *
   *  Absent for session shapes with no long-lived connection (sandbox
   *  proxy, print arm, future transports). */
  onDisconnect?(listener: (err: Error) => void): void
  send(message: unknown): AsyncIterable<AgentStreamEvent>
  cancel(): Promise<void>
  /** Resolve a permission request the driver parked in permission-hold mode
   *  (see the pending-permissions inbox below). `requestId` is the driver's
   *  own stable id, surfaced on the `agent-prompt` event's `toolCallId`.
   *  Returns true when a matching parked request was resolved. Absent for
   *  drivers that don't model held permissions (sandbox proxy, future
   *  transports). */
  respondPermission?(
    requestId: string,
    resolution: AcpPermissionResolution,
  ): boolean | Promise<boolean>
  /** Subscribe to events the agent emits while no turn is in flight — its
   *  own wake-up when a background task settles, and the task lifecycle
   *  itself. Mirrors `@agentproto/driver-agent-cli`'s
   *  `AgentCliRuntimeSession.onOutOfTurnEvent`. Returns an unsubscribe
   *  function. Absent for drivers that can't produce such events. */
  onOutOfTurnEvent?(listener: (event: AgentStreamEvent) => void): () => void
  /**
   * Switch the active model on this LIVE session — mirrors
   * `@agentproto/driver-agent-cli`'s `AgentCliRuntimeSession.setModel`
   * without importing it (this package stays driver-decoupled, same
   * reasoning as the rest of this structural interface). Optional: absent
   * for a session shape that doesn't support live model switching (a
   * sandboxed proxy session, or a future non-agent-cli transport) —
   * `SessionsRegistry.setModel` treats a missing method as
   * `{applied:false, reason:"not-supported"}` rather than throwing.
   */
  setModel?(modelId: string): Promise<SetSessionModelResult>
  /**
   * Switch the reasoning/compute budget on this LIVE session — mirrors
   * `@agentproto/driver-agent-cli`'s `AgentCliRuntimeSession.setEffort`
   * (ACP `session/set_config_option(configId:"effort")`), same driver-decoupled
   * structural-mirror reasoning as `setModel` above. Optional: absent for a
   * session shape with no live config surface (sandboxed proxy, future
   * transport) — `SessionsRegistry.setEffort` treats a missing method as
   * `{applied:false, reason:"not-supported"}` rather than throwing.
   */
  setEffort?(effort: string): Promise<SetSessionEffortResult>
  /**
   * Switch the native posture (harness mode) on this LIVE session — mirrors
   * `@agentproto/driver-agent-cli`'s `AgentCliRuntimeSession.setSessionMode`
   * (ACP `session/set_mode`). Optional, same treatment as `setModel`/`setEffort`.
   */
  setSessionMode?(modeId: string): Promise<SetSessionModeResult>
  /**
   * The harness's advertised session modes captured at connect time
   * (`SessionModeState.availableModes`, #482 ACP capability read-surface).
   * `SessionsRegistry.setPosture` resolves a requested posture against this to
   * decide native-live vs restart (SPEC §3.4a). Absent/empty for arms with no
   * native mode registry — treated as "no native mode", so any posture pick
   * routes to restart.
   */
  readonly availableModes?: readonly SessionMode[]
  /**
   * The harness's advertised session CONFIG options captured at connect time
   * (the ACP `session/new` / `session/load_session` response `configOptions`)
   * -- mirrors `@agentproto/driver-agent-cli`'s
   * `AgentCliRuntimeSession.availableConfigOptions`.
   *
   * This is the read-surface that tells a client WHICH values the running
   * agent accepts for a given config option: the `model` entry carries the
   * model vocabulary the agent itself validates against, and an id outside it
   * is rejected outright ("Invalid value for config option model"). Absent /
   * empty for arms with no config registry (print, proprietary) -- treated as
   * "no advertised vocabulary", never as "empty vocabulary".
   */
  readonly availableConfigOptions?: readonly SessionConfigOption[]
  /** Canonical postures the adapter enforces through its own isolated spawn
   *  config even with no advertised mode — mirrors
   *  `AgentCliRuntimeSession.spawnEnforcedPostures` (claude-code, opencode).
   *  Lets posture surfaces report `spawn-config` instead of advisory. */
  readonly spawnEnforcedPostures?: readonly string[]
  /** Which program the session runs; recorded as `SessionDescriptor.program`. */
  program?: import("@agentproto/harness").AgentCliProgram
  /** Whether the agent accepts steering — mirrors
   *  `@agentproto/driver-agent-cli`'s `AgentCliRuntimeSession.steeringSupported`
   *  (ACP `_session/steering`, advertised at initialize). */
  readonly steeringSupported?: boolean
  /** Set by the driver when the connect-time model apply was REJECTED: the
   *  session is alive on the adapter's own default model, not the requested
   *  one. Recorded onto {@link SessionDescriptor.modelApplyRejection} at spawn
   *  and restart so the descriptor stops claiming the requested model. Absent
   *  for arms/adapters with no connect-time config apply. `running` is the
   *  model a box daemon named, for a session proxied from a box. */
  readonly modelApplyRejection?: { requested: string; reason: string; running?: string }
  /** Inject content into the turn in flight — mirrors
   *  `AgentCliRuntimeSession.steer`: `"steered"` (injected), `"promptRequired"`
   *  (no host turn in flight — deliver as a normal prompt), `"unsupported"`.
   *  Never throws. Absent for sessions that can't steer. */
  steer?(content: unknown): Promise<"steered" | "promptRequired" | "unsupported">
  /** The daemon's rules hold the permission requests a written rule speaks about, on a session that does not hold them all (`approvals/native-lines`). Absent: no. */
  heldByRules?: boolean
  /** `daemonShutdown` ⇒ the daemon process is exiting: skip any slow
   *  pre-teardown work (a sandbox's work-branch delivery) and release the
   *  underlying resource immediately. */
  close(opts?: {
    daemonShutdown?: boolean
    /** Set by the idle reaper for a sandboxed session: the sandbox proxy runs
     *  a final checkpoint before teardown and stamps the ledger row with the
     *  reap provenance. Other sessions ignore it. */
    idleReap?: { idleMs: number; sessionId?: string }
    /** Explicit session death (operator kill / crash): force a KILL teardown
     *  even when the box's lifecycle would otherwise pause. A `reuse`-only
     *  policy must not pause a box the operator just killed; a spawn that
     *  explicitly asked for pause (`lifecycle.pause_after_idle`, reflected on
     *  the descriptor's `sandboxPauseAfterIdleMs`) still pauses. Other
     *  sessions ignore it. */
    deathRelease?: boolean
  }): Promise<void>
  /**
   * Sandbox proxies only: peek at the data needed to re-attach to this
   * session's box after a host-daemon restart, WITHOUT detaching. Stamped
   * onto the descriptor at snapshot time (`SessionDescriptor.sandboxReattach`)
   * so even a crash leaves a usable record. Absent/undefined ⇒ the session is
   * not re-attachable (a plain local session, a device sandbox).
   */
  detachRecord?(): SandboxDetachRecord | undefined
  /**
   * Sandbox proxies only: the daemon is shutting down — close the connection
   * to the box's session WITHOUT killing it or stopping/pausing the box. Sync
   * and idempotent (it also runs from `shutdownImpl`'s sync path). After this
   * the in-flight `send()` parks forever instead of erroring, so the turn loop
   * never mis-reads the severed stream as a dead session. Returns the record
   * to persist, or undefined when the session isn't detachable.
   */
  detach?(): SandboxDetachRecord | undefined
  /** Best-effort async half of `detach()`: re-arm the box's lifetime so it
   *  outlives the restart gap. Never throws. */
  extendDetachedLifetime?(): Promise<void>
  /** Re-attach only: classify the box's session so the boot pass knows
   *  whether a turn is in flight / unseen events are waiting. Never throws. */
  probeReattach?(): Promise<SandboxReattachProbe>
  /** Re-attach only: consume the box's already-running (or just-finished)
   *  turn from the saved transcript cursor — no prompt is sent. */
  resumeTurn?(): AsyncIterable<AgentStreamEvent>
}

/** What a detached sandbox session persists to find its box session again. */
export interface SandboxDetachRecord {
  /** Session id on the BOX's own daemon. */
  remoteSessionId: string
  /** Last box-transcript `seq` this host consumed — replay resumes after it. */
  transcriptSeq: number
}

/** The box session's state as seen by a re-attaching host. */
export interface SandboxReattachProbe {
  /** `gone`: the box daemon has no such session; `ended`: it exists but its
   *  adapter session already finished; `busy`: a turn is in flight;
   *  `backlog`: idle but unseen stream events are waiting; `idle`: nothing to
   *  replay; `unreachable`: the box couldn't be asked (transient). */
  state: "gone" | "ended" | "busy" | "backlog" | "idle" | "unreachable"
  detail?: string
}

/** Result of `SessionsRegistry.setModel` — see that method's doc comment. */
export interface SetSessionModelResult {
  applied: boolean
  /** The model id now active. Present only when `applied` is true. */
  model?: string
  /** Present only when `applied` is false — see
   *  `@agentproto/driver-agent-cli`'s `SetModelResult` for the reason
   *  vocabulary this passes through verbatim. */
  reason?: string
  /**
   * Present only on the model↔route guard refusal (SPEC risk R2 / §4.4): the
   * requested model's route-identity crosses the session's current route/vendor
   * boundary, which a live `setModel` cannot perform (route is a spawn-time
   * `ANTHROPIC_BASE_URL`, not a live ACP config option). The daemon refuses the
   * live switch (`applied:false, reason:"requires-restart"`) rather than
   * silently keeping the old endpoint, and hands back the override a
   * restart-with-override (step 6) should carry to apply model + route together.
   */
  suggestedOverride?: { route: RouteSpec; model: string }
}

/**
 * Result of `SessionsRegistry.setEffort` — mirrors the driver's
 * `SetEffortResult` (see `AgentSessionLike.setEffort`). Effort is a per-model
 * capability (SPEC §3.9); a rejected label is a soft `{applied:false, reason}`
 * (SPEC risk R7), never thrown.
 */
export interface SetSessionEffortResult {
  applied: boolean
  /** The effort label now active. Present only when `applied` is true. */
  effort?: string
  /** Present only when `applied` is false — passes the driver's reason through
   *  verbatim (`"not-supported"`, or the wrapper's own rejection detail). */
  reason?: string
}

/** Result of a mid-session `setSessionMode` attempt on the driver session —
 *  structural mirror of `@agentproto/driver-agent-cli`'s `SetSessionModeResult`,
 *  used by {@link AgentSessionLike.setSessionMode}. */
export interface SetSessionModeResult {
  applied: boolean
  /** The mode id that took effect. Present only when `applied` is true. */
  modeId?: string
  /** Present only when `applied` is false — the driver's reason verbatim. */
  reason?: string
}

/**
 * Result of `SessionsRegistry.setPosture` (SPEC §4.2, build step 5). A posture
 * that maps to a native advertised harness mode is switched LIVE via
 * `setSessionMode` (`applied:true`); one with no native mode (prompt-injected /
 * env-applied) is NOT forced live — it resolves
 * `{applied:false, reason:"requires-restart"}` so the caller routes it through
 * the restart-with-override path (step 6, not implemented here).
 */
export interface SetSessionPostureResult {
  applied: boolean
  /** The posture now active. Present only when `applied` is true. */
  posture?: Posture
  /** The native harness mode id switched to — present only on a native
   *  (`applied:true`) switch, so a caller can echo exactly what took effect. */
  modeId?: string
  /** Present only when `applied` is false — `"requires-restart"` when the
   *  posture has no native mode (prompt/env apply-path needs a fresh spawn),
   *  `"not-supported"` for a session with no live mode surface, or the harness's
   *  own rejection detail when a native switch was attempted and refused. */
  reason?: string
  /** How the requested posture resolved against the harness's advertised modes
   *  (`native` | `prompt` | `noop` | `unavailable`, from `resolvePosture`) —
   *  lets the caller distinguish "needs restart because prompt-injected" from a
   *  genuine native-switch rejection. */
  resolution?: "native" | "prompt" | "noop" | "unavailable"
  /** How the requested posture is ENFORCED once applied (`postureEnforcement`,
   *  canonical-posture.ts) — on a `requires-restart` result this says whether
   *  the restart lands a real boundary (`spawn-config`, e.g. opencode
   *  `bypass`) or only the advisory preamble (`prompt-advisory`). */
  enforcement?: PostureEnforcement
}

/**
 * Minimal PTY surface — structurally compatible with
 * @agentproto/acp/tunnel's PtyProcess (node-pty's IPty wrapper). The
 * runtime declares its own so this package stays native-free; the
 * cli's pty-factory util constructs values that satisfy both.
 */
export interface PtyProcess {
  readonly pid: number
  write(data: string): void
  /** `pixelSize` fills the pixel fields of the PTY window size
   *  (`ws_xpixel`/`ws_ypixel`) when the PTY library supports it. */
  resize(cols: number, rows: number, pixelSize?: { width: number; height: number }): void
  kill(signal?: string): void
  onData(handler: (data: string) => void): void
  onExit(handler: (event: { exitCode: number; signal?: number }) => void): void
}

export interface PtyFactoryOptions {
  command: string
  args: string[]
  cwd?: string
  env?: Record<string, string>
  cols: number
  rows: number
}

export type PtyFactory = (opts: PtyFactoryOptions) => PtyProcess

/**
 * The billing-auth resolver's OBSERVABLE echo, recorded on a session
 * descriptor. `mode` + `fingerprint` are always present when recorded (a
 * credential resolved); `provider` / `credentialSource` / `setEnv` are the
 * multi-provider resolver's additions (DECISION 9③/10②) — optional for
 * back-compat with descriptors from before that resolver shipped.
 */
export interface SessionAuthEcho {
  mode: "subscription" | "api-key"
  fingerprint: string
  provider?: string
  credentialSource?:
    | "explicit-config"
    | "providers-store"
    | "claude-code-oauth"
    | "cli-local-login"
    | "subaccount"
    | "none"
  setEnv?: string
}

/**
 * The `access` axis's descriptor ECHO (SPEC §3.6/§3.7) — a non-secret
 * description of the NAMED auth profile attached to the session, recorded so a
 * client chip can NAME the wallet ("Jeremy Max") without re-resolving it. This
 * is deliberately separate from {@link SessionAuthEcho}, which stays as-is: the
 * `auth` echo is the resolver's observable output (mode + credential
 * fingerprint), this is the profile IDENTITY the operator selected. NEVER the
 * credential — `profileRef` resolves through `@agentproto/auth` at read time
 * (`packages/auth/src/profile-types.ts:24`, #470). `profileRef` is always set
 * when this object is present (the profile is the reason it exists); the rest
 * mirror the `AuthProfile` fields the chip renders.
 */
export interface SessionAccessProfileEcho {
  profileRef: string
  label?: string
  /** Billing endpoint, deliberately distinct from the model's vendor. */
  endpoint: string
  method: AuthMethod
  /** The sub-account (org / workspace / project) the profile is pinned to. */
  subaccount?: { kind: string; id: string; name?: string }
  /** `true`: the adapter's CLI uses, and renews, the stored login of this
   *  profile itself. `false`: it uses another login, its own. Absent: it was
   *  handed the credential. */
  ownLogin?: boolean
}

/**
 * One live waiter behind a session's {@link SessionDescriptor.watchers} count
 * (#session-visibility). Captured at `monitorSessionWait` attach time and held
 * only for the life of that wait — never persisted, never updated in place
 * (a snapshot of the waiter's label at attach time, not a live mirror of it).
 */
export interface SessionWatcherInfo {
  /** The waiting session's id, when this wait was initiated by an agent
   *  session via the orchestrator scope (`callerScope.ownerSessionId`).
   *  Absent for an anonymous CLI/HTTP waiter — it still counts toward
   *  `watchers`, it just can't be named. */
  watcherSessionId?: string
  /** Best-effort label/title for `watcherSessionId`, resolved once at attach
   *  time. A later rename of the watching session is not reflected. */
  watcherLabel?: string
  /** What this wait is blocking on — mirrors `session_monitor`'s `event`
   *  parameter (`SessionWaitEvent` in orchestration-tools.ts; kept as a plain
   *  string here so the registry doesn't depend on the tool-layer type). */
  event: string
  /** The wait's configured timeout, ms — absent for the MCP tool's default. */
  timeoutMs?: number
  /** ISO 8601 timestamp this waiter attached. */
  since: string
}

/** Provenance stamped onto a `session_continue_fresh` target by
 *  {@link SessionDescriptor.handoff} — which harness the checkpoint moved
 *  from/to and when. `fromHarness === toHarness` for a same-harness
 *  continuation; they differ for a genuine cross-harness handoff
 *  (claude-code -> opencode, etc). */
export interface SessionHandoff {
  fromHarness: string
  toHarness: string
  /** ISO 8601 timestamp the handoff spawn completed. */
  at: string
}

/**
 * Where a still-`starting` session's worktree provisioning stands in the
 * daemon-wide provisioning queue (heavy phases, `depsCmd` above all, are
 * throttled so a burst of spawns cannot melt the host). Present only while
 * provisioning is in flight; cleared when it finishes, fails, or is cancelled.
 */
export interface SessionProvisioning {
  /** `queued`: waiting for a heavy-phase slot. `running`: provisioning is
   *  actually executing (the cheap prep, or a granted heavy segment). */
  state: "queued" | "running"
  /** 1-based projected dispatch position; only while `queued`. */
  position?: number
  /** The phase queued for (`queued`) or currently executing (`running`). */
  phase: WorktreeProvisionPhase
  /** ISO-8601 instant provisioning began (the spawn), constant across the
   *  queued and running states so `now - startedAt` is the total wait. */
  startedAt: string
}

/** Persisted re-attach coordinates — see `SessionDescriptor.sandboxReattach`. */
export interface SandboxReattachRecord extends SandboxDetachRecord {
  /** ISO instant of the graceful detach; absent on a crash-stamped record. */
  detachedAt?: string
}

/**
 * A `session/request_permission` request parked by a permission-hold session,
 * awaiting a human/orchestrator decision through the cross-session inbox
 * (`permissions_list` / `permissions_respond`, `GET /permissions` /
 * `POST /permissions/:id`, `agentproto permissions ls|approve|deny`).
 */
export interface PendingPermission {
  /** Stable id — the driver's own request id, unique across sessions. Pass to
   *  `respondPermission`. */
  id: string
  sessionId: string
  /** ACP tool-call id the request was raised for (== `id` today; kept distinct
   *  so a future driver can surface a separate correlation id). */
  toolCallId: string
  /** Tool title/kind the agent is asking permission for, when known. */
  toolName?: string
  /**
   * The tool's own name (`Write`, `Bash`, `mcp__<server>__<tool>`) when the harness established it. `toolName` above is the title shown to a person
   * and is not an identity: decide on this one. Absent: the name is unknown.
   */
  resolvedToolName?: string
  /** The name the request itself declares (OpenCode), declared and NOT proved: for display and for rules that hold or refuse. Nothing is approved on it: approvals read `resolvedToolName`. */
  declaredToolName?: string
  /** Human-readable "Allow X?" line. */
  text: string
  /** Options the agent offered (ACP `requestPermission` shape). */
  options: Array<{ optionId: string; name?: string; kind?: string }>
  /** ISO timestamp the request was parked. */
  requestedAt: string
  /**
   * The tool call's raw input (e.g. a Bash tool's command string), carried
   * through from the ACP `agent-prompt` event's `rawInput` field when the
   * driver supplied one. Harness-shaped and untyped — don't assume a stable
   * schema across adapters.
   */
  rawInput?: unknown
  /**
   * The tool call's `_meta` (e.g. mastra-agent's `mastra-agent/suspendPayload`
   * carrying a submit_plan's plan text), carried through from the ACP
   * `agent-prompt` event's `_meta` field when the driver supplied one.
   * Harness-shaped and untyped — don't assume a stable schema across adapters.
   */
  _meta?: unknown
  /** AIP-45 request kind from the `agent-prompt` event (absent reads as
   *  "tool-permission"), carried through unchanged. */
  request?: string
  /** AIP-45 `question` payload from the `agent-prompt` event, unchanged.
   *  With `fields`, answer it with `respondPermission(id, { answers })`. */
  question?: AgentPromptQuestion
  /** AIP-45 `planApproval` payload from the `agent-prompt` event, unchanged. */
  planApproval?: unknown
}

/** How a caller resolves a pending permission — an explicit `optionId` wins
 *  over the `decision`→option mapping (approve → an allow-flavored option,
 *  deny → a reject-flavored option). `scope: "always"` prefers an
 *  allow-always option when the request offers one. `feedback` is optional
 *  free text (e.g. "reject, but do X instead") sent alongside the outcome —
 *  the acp client forwards it on the ACP outcome's `_meta`
 *  (`agentproto/feedback`) for adapters that consume it (mastra-agent folds
 *  it into a suspension's resumeData). */
export interface PermissionRespondInput {
  decision: "approve" | "deny"
  optionId?: string
  scope?: "once" | "always"
  feedback?: string
  /** Answers to a multi-field question (`PendingPermission.question.fields`),
   *  keyed by field id. When set, `decision` / `optionId` / `scope` /
   *  `feedback` are ignored: the question is submitted with these answers. */
  answers?: AgentPromptAnswers
}

export type PermissionRespondResult =
  | { ok: true; permission: PendingPermission; decision: "approve" | "deny"; optionId?: string }
  | {
      ok: false
      error: "not_found" | "session_gone" | "no_matching_option" | "unsupported" | "invalid_answers"
      message: string
    }

/** Result of `SessionsRegistry.refreshAgentRole` — see that method's doc. */
export type AgentRoleRefreshOutcome =
  | {
      ok: true
      roleChanged: boolean
      toolsChanged: boolean
      roleHash: string
      toolsHash: string
      /** How the role-update notice was delivered — present only when
       *  `roleChanged` and not `dryRun`. */
      delivered?: { via: MessageDeliveryVia }
      warnings: string[]
    }
  | {
      ok: false
      code: "no_session" | "not_manifest_spawned" | "session_not_alive" | AgentManifestRefError["code"]
      message: string
    }

/** Input to `SessionsRegistry.closeWithOutcome`. `verdict: "done" |
 *  "abandoned"` records the Level 2 fields onto the session's
 *  `SessionOutcome` and actually closes it; `"blocked" | "needs-input"`
 *  records the SAME `note`/`judgedBy` onto `SessionDescriptor.wrapupFlag`
 *  instead and never touches the session's liveness. See {@link
 *  SessionOutcome} / {@link SessionDescriptor.wrapupFlag} for the field
 *  meanings. */
export interface CloseWithOutcomeInput extends OutcomeDetail {
  verdict: "done" | "abandoned" | "partial" | "failed" | "blocked" | "needs-input"
  /** Overrides the outcome's derived summary when given (e.g. a judge's own
   *  written summary) — trimmed the same way `deriveSessionOutcome` trims
   *  `lastAssistantText`. Omitted keeps whatever `deriveSessionOutcome`
   *  computed from the session's own last assistant message. Ignored for a
   *  `"blocked"`/`"needs-input"` verdict (there's no outcome to summarize —
   *  nothing closed). */
  summary?: string
  note?: string
  /** A judge session id, or `"steward-rules"` for a deterministic close with
   *  no judge in the loop. */
  judgedBy?: string
  source: "judged" | "declared"
}

/** The declared outcome a manual stop (or `steward act` on an ended row)
 *  stamps onto a session: the verdict plus the structured detail. */
export type StopOutcomeInput = StopOutcome

/** How the boot reattach pass resolved one detached sandbox row. */
export type SandboxReattachResult =
  | {
      kind: "attach"
      agentSession: AgentSessionLike
      probe: SandboxReattachProbe
      readUsage?: () => Promise<UsageReadResult | null>
    }
  /** The box (or its session) no longer exists. */
  | { kind: "gone"; detail?: string }
  /** The box answered but its agent session had already finished. */
  | { kind: "ended"; detail?: string }
  /** Transient: the box couldn't be reached — row falls back to the plain
   *  `daemon-restart` ghost (eager resume / continue-interrupted apply). */
  | { kind: "failed"; detail?: string }

export interface SandboxReattachOutcome {
  status: "reattached" | "gone" | "ended" | "failed" | "skipped"
  /** True when a turn was already running (or had unseen events) and is now
   *  being replayed into the host transcript. */
  resumedTurn?: boolean
}

/** Restart bookkeeping for sandbox sessions, as surfaced on `/health`. */
export interface WakeWarning {
  kind: "held-by-receiver-bypass"
  sessionId: string
  pid?: number
  since: string
  message: string
}

export interface SandboxSessionStats {
  /** Provider-box sessions currently attached and live in this daemon — the
   *  number a restart right now would DETACH rather than kill. */
  attached: number
  reattach: {
    /** Rows this boot found detached by the previous process. */
    detachedAtBoot: number
    reattached: number
    gone: number
    failed: number
    /** Rows detached at boot that belong to a workspace bucket this daemon
     *  does not serve — left untouched for the daemon that does. Never
     *  reported as `pending`. */
    unserved: number
    /** `detachedAtBoot` minus everything resolved so far (and minus
     *  `unserved`). */
    pending: number
  }
}

export interface RegisterBrowserInput {
  /** Adapter id (e.g. "camofox", "bureau", "chromium"). */
  adapterId: string
  /** Port the browser service listens on. */
  port: number
  /** Base URL of the browser service (e.g. "http://127.0.0.1:9377"). */
  baseUrl: string
  /** Execution location — "local" (default) or "cloud". Included in the
   *  dedup key so a cloud call never returns a pre-existing local session. */
  location?: "local" | "cloud"
  /** PID of the service process — undefined when managed by launchd/systemd. */
  pid?: number
  /** True when the service was already healthy before this call (idempotent start). */
  wasAlreadyRunning: boolean
  /** Initial lifecycle status. "running" when the service is confirmed
   *  healthy; "starting" when a non-blocking cold start returned before the
   *  service finished converging (health-wait continues in the background and
   *  `browser_status` / `list_browsers` flip it to running once up).
   *  Defaults to "running" when omitted. */
  status?: Extract<SessionStatus, "running" | "starting">
  /** Async shutdown callback — called by kill() best-effort. */
  stop: () => Promise<void>
  label?: string
}

export interface RegisterSessionInput {
  /** Pre-existing child process to adopt (e.g. from a tunnel spawn). */
  child: ChildProcess
  /** Stable id — typically the tunnel's execId so callers cross-ref. */
  id: string
  workspaceSlug: string
  /** Display label for the descriptor's `command` field. */
  command: string
  kind?: SessionKind
  label?: string
  /** Provenance stamped on the descriptor (lifecycle filters, `session_list`
   *  grouping) — `app-service:<appId>` for an adopted app-service process. */
  origin?: string
  /** Full argv of the adopted child — recorded verbatim on the descriptor. */
  argv?: string[]
  /** Working directory the child was spawned in — recorded on the descriptor. */
  cwd?: string
}

/** Host-attested owner of a session started through a pairing grant. */
export interface HostGrantSessionFields {
  hostGrantFingerprint?: string
}

export interface SpawnAgentInput extends CostCapFields, HostGrantSessionFields {
  workspaceSlug: string
  cwd: string
  /** Optional pre-set id — lets the spawner (session-spawn.ts) mint the
   *  id BEFORE `agentSession` is started, so it can be baked into the
   *  child's own `mcpServers` callback URL as `callerSessionId` (PR 7 /
   *  Gap 7 provenance) — the id has to exist before the child's static
   *  MCP config is written, which is before `spawnAgent` itself returns
   *  one. Same pattern as `SpawnSessionInput.id`. Omit to generate one
   *  here, as before. */
  id?: string
  /** Driver-built session ready to receive turns. Caller resolves
   *  the adapter, calls createAgentCliRuntime(handle).start({cwd}),
   *  and hands the result here. */
  agentSession: AgentSessionLike
  /** Adapter slug for the descriptor (display only). */
  adapterSlug: string
  /** The addressable handle the spawner asks for (`sessions start --slug`).
   *  Slugified; a stopped session holding it gives it up, a live one makes
   *  this one `-2`, `-3`, … (the `spawnPty` rule). Omit to derive it from the
   *  title, label or adapter. */
  slug?: string
  /** Manifest-declared resume capability, recorded verbatim onto
   *  {@link SessionDescriptor.resumable} — see that field's doc. */
  resumable?: boolean
  /** Manifest-declared native-terminal resume capability, recorded verbatim
   *  onto {@link SessionDescriptor.nativeTerminalResume} — see that field's doc. */
  nativeTerminalResume?: boolean
  /** Manifest-declared `capabilities.hooks` (AIP-71), recorded verbatim onto
   *  {@link SessionDescriptor.nativeHooks}. See that field's doc. Not the
   *  AIP-68 clerk `hooks` option (`SpawnAgentSessionInput.hooks`). */
  nativeHooks?: readonly HookCapabilityView[]
  /** Canonical harness slug — recorded on the descriptor; defaults to adapterSlug. */
  harness?: string
  /** Manifest-declared `routeSelection` (AIP-45) — recorded verbatim onto
   *  {@link SessionDescriptor.routeSelection} so live `setModel` can apply
   *  the same wire normalization as spawn. */
  routeSelection?: "free" | "derived-from-model"
  /** Manifest-declared provider (`authDescriptor.provider`) — recorded onto
   *  {@link SessionDescriptor.adapterProvider} so live `setModel` knows when
   *  to bare a direct `vendor/product` ref; ignored for derived adapters. */
  adapterProvider?: string
  /** Manifest-declared `authDescriptor.modelDerivedApiKey` — recorded onto
   *  {@link SessionDescriptor.modelDerivedApiKey} so live `setModel` applies
   *  the same router re-prefixing the spawn path used. */
  modelDerivedApiKey?: boolean
  /** Optional initial prompt to dispatch immediately. The promise
   *  the registry returns resolves AFTER the spawn — the prompt
   *  runs in the background, projecting events into the ring
   *  buffer. Skip to spawn idle. A plain string, or a content-block
   *  prompt (attachment-bearing first message) — see
   *  `SpawnAgentSessionInput.prompt`'s doc. */
  initialPrompt?: string | Record<string, unknown> | unknown[]
  /** The daemon-composed SYSTEM slice of {@link initialPrompt} — the part
   *  it synthesized ahead of the CALLER's ask (role disposition, lineage
   *  line, AGENTS.md, posture preamble). The adapter still receives the
   *  single concatenated `initialPrompt` unchanged; this metadata lets the
   *  daemon's OWN event stream record that slice as a `system-prompt` turn
   *  (ahead of the `user-prompt`) so UIs can fold it instead of rendering
   *  it as a user bubble. Absent ⇒ the whole `initialPrompt` is treated as
   *  user text (no synthesized preamble, e.g. a human reprompt). */
  initialPromptSystem?: string
  label?: string
  /** Correlation key of the work this session does: the task the session was
   *  spawned FOR. Recorded on {@link SessionDescriptor.taskId} so a relaunch
   *  naming the same task id resumes THIS session's last checkpoint (crash
   *  resume, see `checkpoint-resume.ts`). */
  taskId?: string
  /** Title to stamp on the descriptor up-front, BEFORE the `initialPrompt`
   *  turn runs. Set by the spawn path from the CALLER's ask (`input.prompt`),
   *  so the self-heal in `runAgentTurn` never derives a title from the
   *  role-prefixed COMPOSED prompt it dispatches as the first turn. */
  title?: string
  /** Pretty command for the descriptor (display only). */
  commandPreview?: string
  /** MCP servers mounted at spawn time. Persisted on the descriptor so
   *  the resume/re-spawn path can re-mount the same toolset (orchestrator
   *  WP1). */
  mcpServers?: AcpMcpServer[]
  /** Resolved skills list at spawn time (`resolveSpawnDefaults`'s merged
   *  explicit ∪ preset ∪ config-defaults result) — recorded verbatim onto
   *  {@link SessionDescriptor.skills}. See that field's doc. */
  skills?: string[]
  /** Resolved imported skills to deliver into the session's isolated config
   *  dir — recorded verbatim onto {@link SessionDescriptor.sessionSkills}. See
   *  that field's doc. */
  sessionSkills?: ResolvedSessionSkill[]
  /** Extra system-prompt text for this spawn — recorded verbatim onto
   *  {@link SessionDescriptor.appendSystemPrompt}. See that field's doc. */
  appendSystemPrompt?: string
  /** Capability bundle ids resolved for this spawn — recorded verbatim onto
   *  {@link SessionDescriptor.bundles}; see that field's doc. */
  bundles?: string[]
  /** Persistent isolated-config dir this spawn passed to
   *  `startSession({ configDir })` — recorded verbatim onto
   *  {@link SessionDescriptor.adapterConfigDir} so restart/lazy-resume can
   *  point the respawned adapter back at the SAME dir (where the provider's
   *  conversation store lives). See that field's doc. */
  adapterConfigDir?: string
  /** Spawning orchestrator's session id — set when the spawn arrived
   *  through the scoped sub-gateway (orchestrator WP4). Recorded on the
   *  descriptor for subtree scoping + quota accounting. */
  parentSessionId?: string
  /** A REMOTE parent (host relay): the descriptor records ONLY the
   *  non-secret part ({@link SessionDescriptor.remoteParent}); the relay
   *  TOKEN is kept in an in-memory map keyed by the session id (see
   *  `parent-relay.ts`'s `rememberRelayToken`), never on a descriptor and
   *  never on disk. Set by the box-side spawn that received a forwarded
   *  `remoteParent` block from the host. */
  remoteParent?: { sessionId: string; url: string; token: string }
  /** CREDENTIAL relay forwarded by the host (see `credential-relay.ts`). The
   *  token stays in memory only (`rememberCredentialRelay`); nothing of it
   *  reaches a descriptor. */
  credentialRelay?: { url: string; token: string }
  /** Source label for the new session (channel/harness). */
  origin?: string
  /** Recursion depth for the new session (orchestrator WP4). Defaults to
   *  0 when omitted (direct/root spawn). */
  depth?: number
  /** The spawn was declared detached (`attach: false`), so a restart must not
   *  attach it to any parent. Recorded on
   *  {@link SessionDescriptor.detached} — see that field's doc. */
  detached?: boolean
  /** The trusted caller that started the spawn (see {@link SessionDescriptor.launchedBySessionId}); daemon-set, never taken from a request. */
  launchedBySessionId?: string
  /** Free-form spawn-time hints, recorded verbatim onto
   *  {@link SessionDescriptor.meta} (e.g. `agent_start.boardId` →
   *  `meta.boardId`). See that field's doc for the contract. */
  meta?: Record<string, string>
  /** Requested model id — recorded on the descriptor for display + echo. */
  model?: string
  /** AIP-45 mode the session was spawned with — recorded onto
   *  {@link SessionDescriptor.mode}. See that field's doc for why a client
   *  needs it (mode-mismatch detection for mid-session model switching). */
  mode?: string
  /** Connect-time model-apply rejection (see
   *  {@link SessionDescriptor.modelApplyRejection}), recorded verbatim. */
  modelApplyRejection?: { requested: string; reason: string }
  /** The model the adapter reports as active at spawn/resume, when it differs
   *  from the requested one (see {@link SessionDescriptor.activeModel}). */
  activeModel?: string
  /** Resolved auth echo (mode + fingerprint + provider/source/setEnv) —
   *  recorded verbatim onto {@link SessionDescriptor.auth}. See that field's
   *  doc for the full contract; the caller (`session-spawn.ts`) computes this
   *  via the billing-auth resolver, never passing the raw credential here. */
  auth?: SessionAuthEcho
  /** Decomposed config-axis echoes (SPEC §3.7) — recorded verbatim onto the
   *  matching {@link SessionDescriptor} fields, the same optional-spread way
   *  `model`/`mode`/`auth` are. All optional; a caller that resolved an axis
   *  passes its echo so the descriptor round-trips it and the picker re-opens
   *  on it. See each descriptor field's doc for the axis contract. */
  effort?: EffortLevel
  posture?: Posture
  /** Agent-owned posture bookkeeping carried across a restart — see
   *  {@link SessionDescriptor.postureSource}. Absent for a caller-set posture
   *  (a fresh spawn or a restart override). */
  postureSource?: "agent"
  /** The caller's ceiling carried across a restart — see
   *  {@link SessionDescriptor.postureCeiling}. Only meaningful with
   *  `postureSource: "agent"`. */
  postureCeiling?: Posture
  route?: RouteSpec
  contextProfile?: ContextProfile
  /** Named auth-profile echo for the `access` axis (SPEC §3.6). Non-secret —
   *  see {@link SessionAccessProfileEcho}. */
  accessProfile?: SessionAccessProfileEcho
  /** Account slot the spawn asked for — see {@link SessionDescriptor.accessSlot}. */
  accessSlot?: string
  /** Prior session id this spawn continues from — set by `restartAgentSession`
   *  (session-restart-core.ts) when this is a restart, recorded verbatim onto
   *  {@link SessionDescriptor.resumedFrom}. Absent for a direct (non-restart)
   *  spawn. */
  resumedFrom?: string
  /** The row this spawn REPLACES (a restart or a continue-fresh): the new row
   *  takes over that row's `slug` verbatim (a user rename included) and the
   *  replaced row gives it up, so a slug keeps naming the one live session of
   *  the conversation instead of drifting to `x-2`, `x-3`, ... at every
   *  restart. Not set by `agent_start.succeeds` (a position handover: the
   *  predecessor stays a live, separately addressable session). Ignored when
   *  the replaced row has no slug. */
  replaces?: string
  /** Human-readable resume path, recorded onto {@link SessionDescriptor.resumeVia}.
   *  Threaded through alongside `resumedFrom` — see that field's doc. */
  resumeVia?: string
  /** Hard ceiling on cumulative session cost (USD). When set and the
   *  adapter's usage reader reports a higher cost at a turn-end, the session
   *  is stopped (best-effort, turn-granular — caps continuation, can't abort
   *  a turn mid-flight). */
  maxCostUsd?: number
  /** Windowed cost-budget cap (phase 4). Stored on the runtime for read-back;
   *  the spawn layer auto-attaches a governance policy that enforces it. Never
   *  kills the session — see {@link SessionRuntime.costBudget}. */
  costBudget?: CostBudget
  /** Opt-in auto-restart policy (restart-scheduler, PR-2), recorded verbatim
   *  onto {@link SessionDescriptor.restartPolicy}. Absent ⇒ today's
   *  lazy-resume-only behaviour. */
  restartPolicy?: RestartPolicy
  /** Opt-in turn-retry policy (`turn-retry.ts`), recorded verbatim onto
   *  {@link SessionDescriptor.turnRetry}. Absent ⇒ no automatic retry. */
  turnRetry?: TurnRetryPolicy
  /** Model policy, recorded verbatim onto {@link SessionDescriptor.modelPolicy}. */
  modelPolicy?: ModelPolicy
  /** The AGENT level of the AIP-68 clerk hook - recorded verbatim onto
   *  {@link SessionDescriptor.clerkHook}. Absent ⇒ this session contributes
   *  no agent level and the less specific level applies. */
  clerkHook?: Partial<ClerkHookConfig>
  /** AIP-46 operator binding, recorded verbatim onto
   *  {@link SessionDescriptor.operator} / {@link SessionDescriptor.operatorDigest}.
   *  Already validated by the spawn core. */
  operator?: string
  operatorDigest?: string
  /** The launch proved {@link operator} (daemon-derived at spawn, never read from a request). Recorded onto {@link SessionDescriptor.operatorProved}. */
  operatorProved?: boolean
  /** The AGENT manifest's tool deny grants, recorded verbatim onto
   *  {@link SessionDescriptor.toolDenyGrants}. Computed by the spawn core. */
  toolDenyGrants?: readonly Grant[]
  /** The refusals the launchers of this spawn inherited, when the caller knows them (an agent step of a run): kept as the session's inherited copy, inert unless `tools.inheritDeny` is `on`. */
  inheritedToolDenyGrants?: readonly Grant[]
  /** The AGENT manifest's opt-in names, recorded onto {@link SessionDescriptor.exposedToolOptIn}. */
  exposedToolOptIn?: readonly string[]
  /** The tool restrictions the spawn decided, recorded onto {@link SessionDescriptor.toolRestrictions}. */
  toolRestrictions?: SessionToolRestrictions
  /** Resolved context-continuity policy — recorded verbatim onto
   *  {@link SessionDescriptor.contextContinuity}. */
  contextContinuity?: ResolvedContextContinuityPolicy
  /** Best-effort usage reader, called on each turn-end to refresh the
   *  cost/token fields on the descriptor. Adapter-specific (e.g. hermes
   *  reads its state.db keyed by the adapter session id). Omit for adapters
   *  with no usage source. */
  readUsage?: () => Promise<import("../accounts/usage.js").UsageReadResult | null>
  /** Opt this session into Langfuse tracing (prompt/completion + tool spans +
   *  tokens/cost). Effective opt-in is `trace ?? opts.langfuseTracingDefault ?? false`. */
  trace?: boolean
  /** True when `agentSession` is a `SandboxAgentSessionProxy` (`agent_start.sandbox`)
   *  rather than a local subprocess-backed session — stamped onto the descriptor
   *  as `remote` since there's no local PID to report. */
  remote?: boolean
  /** Provider-assigned sandbox id, when `remote` is true. */
  sandboxId?: string
  /** Device-sandbox identity mapping (BOOTSTRAP P7a) — the HOST session id
   *  the device provider's inner `agent_start` created; stamped onto
   *  {@link SessionDescriptor.hostSessionId}. Omit for every non-device
   *  spawn (or when the host returned no usable id). */
  hostSessionId?: string
  /** Device-sandbox identity mapping (BOOTSTRAP P7a) — the paired host's
   *  fingerprint (or the raw `device:<…>` target when the provider couldn't
   *  resolve one); stamped onto {@link SessionDescriptor.hostFingerprint}. */
  hostFingerprint?: string
  /** Sandbox provider slug, when `remote` is true — see
   *  `SessionDescriptor.sandboxProvider`. */
  sandboxProvider?: string
  /** Box egress address and pool slot, see `SessionDescriptor.sandboxEgressIp`. */
  sandboxEgressIp?: string
  sandboxEgressSlot?: string
  /** Composite-provider choice, when `remote` is true — see
   *  `SessionDescriptor.sandboxProviderChoice`. */
  sandboxProviderChoice?: SandboxProviderChoice
  /** Non-secret sandbox config replayed on re-attach — see
   *  `SessionDescriptor.sandboxConfig`. */
  sandboxConfig?: Record<string, unknown>
  /** What session close does to the box, when `remote` is true — see
   *  `SessionDescriptor.sandboxTeardown`. */
  sandboxTeardown?: "kill" | "pause"
  /** The spec's idle-pause window — see `SessionDescriptor.sandboxPauseAfterIdleMs`. */
  sandboxPauseAfterIdleMs?: number
  /** The work branch inside the box — see `SessionDescriptor.sandboxDeliveryTarget`. */
  sandboxDeliveryTarget?: SandboxDeliveryTarget
  /** HOST repo root behind the box checkout — see
   *  `SessionDescriptor.sandboxRepoRoot`. */
  sandboxRepoRoot?: string
  /** Per-spawn checkpoint override — see `SessionDescriptor.sandboxCheckpointOverride`. */
  sandboxCheckpointOverride?: SandboxCheckpointConfig | false
  /** Preflight probe ids of the spawn, see `SessionDescriptor.preflight`. */
  preflight?: string[]
  /** Effective adapter confinement, resolved by the caller — see
   *  `SessionDescriptor.commandSandbox`. */
  commandSandbox?: "off" | "workspace" | "strict"
  /** Write scope of that confinement — see {@link CommandSandboxEcho}. */
  commandSandboxWrites?: "workspace"
  commandSandboxUnreadable?: string[]
  /** Port-to-URL map from the booted sandbox — see
   *  `SessionDescriptor.sandboxPorts`. */
  sandboxPorts?: Record<number, string>
  /** WP3 — in-box app-serve echo (`agent_start.appServe`), recorded verbatim
   *  onto {@link SessionDescriptor.appServe}. See `sandbox-app-serve.ts`. */
  appServe?: SessionAppServeInfo
  /** True when the driver session was started in permission-hold mode
   *  (`AgentCliStartOptions.permissionHold`) — its `agent-prompt` events carry
   *  respondable permission requests. Gates whether the registry registers
   *  them in the pending-permissions inbox. Default false. */
  permissionHold?: boolean
  /** Recorded verbatim onto {@link SessionDescriptor.notifyParentOnCrash} —
   *  see that field's doc. Default false. */
  notifyParentOnCrash?: boolean
  /** Recorded onto {@link SessionDescriptor.notifyParent} — see its doc.
   *  Generalized form of `notifyParentOnCrash` (`turn-end`, `awaiting-input`,
   *  `exited`); a non-empty list implies `exited`. */
  notifyParent?: import("./notify-parent.js").NotifyParentEvent[]
  /** Recorded verbatim onto {@link SessionDescriptor.sentinelAutoWatch} — see
   *  that field's doc. `undefined` = allowed. */
  sentinelAutoWatch?: boolean
  /** Exempt this session from the idle-reaper (`isReapable` in
   *  idle-reaper.ts) regardless of how long it sits idle — stamped straight
   *  onto `SessionDescriptor.keepAlive`. Default false. */
  keepAlive?: boolean
  /** Recorded verbatim onto {@link SessionDescriptor.worktreeAutoProvisioned}
   *  — see that field's doc. Set by `session-spawn.ts` from
   *  `WorktreeDecision.provision.implicit`. Default false. */
  worktreeAutoProvisioned?: boolean
}

/** `SpawnAgentInput` minus the fields that only exist once the driver's
 *  `startSession` has actually run — see `spawnAgentPending`'s doc for why
 *  everything else is safe to record up front. */
export type SpawnAgentPendingInput = Omit<
  SpawnAgentInput,
  "agentSession" | "commandPreview" | "resumable" | "nativeTerminalResume" | "initialPrompt"
> & {
  /** Invoked once when the placeholder reaches a terminal status (killed, or
   *  settled failed) while provisioning may still be in flight — the hook
   *  that aborts the provisioner so a killed spawn leaves no queued entry
   *  and no orphaned install. Never invoked after a successful settle. */
  onCancel?: () => void
  /** Which provisioning phase the placeholder reports while it waits.
   *  Default "worktree"; a sandbox boot passes "sandbox" so a `starting` row
   *  does not claim a worktree it will never create. */
  provisioningPhase?: WorktreeProvisionPhase
}

/** The deferred outcome `settlePendingAgent` resolves a placeholder with —
 *  see that method's doc. */
export type PendingAgentOutcome =
  | {
      ok: true
      agentSession: AgentSessionLike
      /** The real cwd (the provisioned worktree, or unchanged when nothing
       *  needed isolating) — replaces the placeholder's best-known cwd. */
      cwd: string
      /** The dir the driver started on: a resume keeps its target's. */
      adapterConfigDir?: string
      commandPreview?: string
      resumable?: boolean
      nativeTerminalResume?: boolean
      /** Manifest-declared `capabilities.hooks` (AIP-71). See
       *  {@link SessionDescriptor.nativeHooks}. Not the AIP-68 clerk `hooks`
       *  option. */
      nativeHooks?: readonly HookCapabilityView[]
      readUsage?: () => Promise<import("../accounts/usage.js").UsageReadResult | null>
      /** Dispatched now that the tree + driver session both exist — never
       *  passed to `spawnAgentPending`, which would race the tree. A plain
       *  string, or a content-block prompt (attachment-bearing first
       *  message) — see `SpawnAgentSessionInput.prompt`'s doc. */
      initialPrompt?: string | Record<string, unknown> | unknown[]
      /** The daemon-composed SYSTEM slice of `initialPrompt` (see
       *  `SpawnAgentInput.initialPromptSystem`) — threaded through the
       *  placeholder so the deferred dispatch records it as a system turn. */
      initialPromptSystem?: string
    }
  | {
      ok: false
      /** Short, readable — stamped verbatim onto `SessionDescriptor.lastError`. */
      message: string
    }

export interface SpawnSessionInput {
  kind: SessionKind
  workspaceSlug: string
  /** Path of the workspace root (for the child's cwd). The registry
   *  doesn't validate it against the workspaces config — caller has
   *  already resolved this. */
  cwd: string
  /** Argv. First element is the binary; rest are passed verbatim. */
  argv: string[]
  /** Extra env on top of the daemon's process.env. */
  env?: Record<string, string>
  /** Optional pre-set id (lets the spawner reference the session
   *  before the spawn returns — useful for telemetry). */
  id?: string
  label?: string
  /** Keep the child's stdin open (default: closed). Most spawned
   *  agents are non-interactive and emit a warning when stdin is a
   *  pipe with no writer (claude-code prints "no stdin data
   *  received in 3s, proceeding without it"). Closing stdin lets
   *  them skip the wait. PTY/terminal kinds that genuinely need
   *  bidirectional IO should opt in via `keepStdin: true` and the
   *  caller is then responsible for writing to `child.stdin`. */
  keepStdin?: boolean
  /** Detach the child into its own process group (node `spawn`'s
   *  `detached: true`). The child's pid is then the group's pgid, so a
   *  caller cleaning up a whole service tree can signal `-pid` — the
   *  app-service runner's kill primitive. Default false (same group as the
   *  daemon, as for every other registry spawn). */
  detached?: boolean
  /** Provenance stamped on the descriptor — lifecycle policy filters read
   *  this (`app-service:<appId>` for managed app-service processes). */
  origin?: string
  /** Exempt this session from the idle-reaper. Only load-bearing for
   *  `kind: "agent-cli"` rows (the reaper never reaps other kinds) but
   *  stamped verbatim for symmetric bookkeeping. */
  keepAlive?: boolean
}

export interface SpawnPtyInput {
  workspaceSlug: string
  cwd: string
  argv: string[]
  /** Initial PTY dimensions. The registry uses min(cols, rows) across
   *  active subscribers thereafter — these are the seed values used
   *  before anyone attaches. */
  cols: number
  rows: number
  /** Extra env on top of process.env. TERM/LANG/PATH are forced by
   *  the factory layer (node-pty.spawn options); don't try to clear
   *  them here. */
  env?: Record<string, string>
  /** Env vars to strip from the inherited `process.env` before spawning —
   *  same scrub semantics as `ResolvedAuthSpec.unsetEnv` (define-agent-cli.ts's
   *  driver applies this by deleting from its own composed env; `spawnPty` has
   *  no such composition step of its own, so `session_restart`'s pty-native
   *  branch passes it here). Without this, a PTY resume that re-resolves the
   *  session's own billing auth still leaks whatever conflicting credential
   *  (e.g. an ambient `ANTHROPIC_API_KEY`) happens to be in the daemon's own
   *  `process.env` — `env` alone can only ADD/override keys, never remove
   *  one inherited from process.env. Applied AFTER `env` overrides so an
   *  explicit override always wins over a scrub of the same key. */
  unsetEnv?: string[]
  /** Desired human handle. Fed to `mintSlug` as the preferred base for the
   *  new session's {@link SessionDescriptor.slug} (ahead of `label`); the
   *  result is de-duplicated against every held session with `-2`, `-3`, …,
   *  so a collision never throws. Used by `findByIdOrName(query)`.
   *
   *  `slug` is the stronger form of the same preference: when set it is the
   *  handle to carry over (a restart forwards `getSlug(prev)` so the new row
   *  keeps the same addressable handle instead of re-minting from the
   *  no-longer-written `name`/`label`). Still normalized + de-duplicated by
   *  `mintSlug`, so it can never collide or throw. */
  slug?: string
  name?: string
  label?: string
  /** Parent attribution + depth — same semantics as `SpawnAgentInput`
   *  (orchestrator WP4): set when the spawn came through a scoped
   *  sub-gateway so `session_tree` shows the PTY under its spawner. */
  parentSessionId?: string
  /** Source label for the new session (channel/harness). */
  origin?: string
  depth?: number
  /** Restart lineage — same semantics as `SpawnAgentInput.resumedFrom` /
   *  `resumeVia`, recorded onto {@link SessionDescriptor.resumedFrom} /
   *  {@link SessionDescriptor.resumeVia}. Set by `session_restart` for the
   *  pty-native/pty-plain branches (session-tools.ts). */
  resumedFrom?: string
  resumeVia?: string
  /** The named access profile the caller already resolved into `env` /
   *  `unsetEnv` for this PTY (see `resolveTerminalAccess`). Recorded on the
   *  descriptor as the non-secret `accessProfile` echo so the Sessions list
   *  names the wallet, exactly like an agent-cli row. */
  accessProfile?: SessionAccessProfileEcho
  /** The row this PTY replaces (a restart): it takes over that row's `slug`
   *  and the replaced row gives it up. See {@link SpawnAgentInput.replaces}.
   *  The replaced row may still be alive here (the PTY restart does not stop
   *  it), which a dead-holder reclaim alone could not handle. */
  replaces?: string
}

export interface RecordCommandInput {
  /** Pre-minted id (`mintSessionId()`), when the caller minted one BEFORE
   *  running the command so it could inject {@link SESSION_ID_ENV} into the
   *  child's own env — see `command-tools.ts`'s `command_execute` and
   *  `cron-scheduler.ts`'s command-action executor. Omitted ⇒ minted here,
   *  same as before this field existed (a command run some other way, with
   *  no env to inject into, e.g. tests). */
  id?: string
  workspaceSlug: string
  /** Working directory the command actually ran in (post cwd-anchoring).
   *  Matched against a fresh session's cwd by `findPriorCommandSessionId`. */
  cwd: string
  command: string
  args: string[]
  /** Fields mirror `command-tools.ts`'s `ExecuteResult` — kept inline here
   *  (rather than importing that type) so sessions.ts has no dependency
   *  on command-tools.ts. */
  exitCode: number
  signal: string | null
  durationMs: number
  stdout: string
  stderr: string
  truncated?: boolean
  /** True when the command was killed for exceeding its `timeoutMs` cap —
   *  mirrors `command-tools.ts`'s `ExecuteResult.timedOut`. */
  timedOut?: boolean
  label?: string
  /** Source label for this command session — same semantics as
   *  `SpawnAgentInput.origin`/`SpawnPtyInput.origin`. Callers should always
   *  pass a concrete value (`command_execute` defaults to
   *  "command_execute" when its caller didn't supply one) so a command
   *  session is never left unlabeled. */
  origin?: string
  /** Id of the session that invoked this one, when the caller genuinely
   *  knows it — see `SessionDescriptor.callerSessionId`. */
  callerSessionId?: string
  /** Parent attribution + depth — same semantics as `SpawnPtyInput` /
   *  `SpawnAgentInput` (orchestrator WP4): set when the command ran
   *  through a scoped sub-gateway so `session_tree` shows the command
   *  session under its invoker. */
  parentSessionId?: string
  /** Recursion depth in the session tree — always recorded (`?? 0` when
   *  absent) so subtree/depth logic never has to special-case a missing
   *  value. Same semantics as `SpawnAgentInput.depth`. */
  depth?: number
}

/** A pull request that a session successfully opened through a code-host
 * driver. `openedAt` is assigned by the registry so callers cannot claim a
 * different timeline. */
export interface OpenedPullRequest {
  adapter: string
  number: number
  url: string
  openedAt: string
  /** ISO timestamp of the daemon's last provenance-footer stamp on this PR
   *  (see `pr-provenance-stamp.ts`). */
  footerStampedAt?: string
  /** Digest of the PR body with the footer stripped at that last stamp, so a
   *  later footerless body can be told apart from a genuine rewrite. */
  footerBodyHash?: string
  /** Consecutive polls that found the footer removed while the body was
   *  unchanged since that stamp. */
  footerRemovals?: number
  /** Stop stamping this PR: its footer was removed deliberately twice. */
  footerDisabled?: boolean
}

export interface RecordOpenedPrInput {
  adapter: string
  number: number
  url: string
}

/**
 * Hook the registry uses to rebuild a dead agent session on demand.
 * Invoked when a prompt arrives for an agent-cli session whose
 * `agentSession` was lost (typically daemon restart). Returns a fresh
 * `AgentSessionLike` bound to the same upstream conversation via
 * `resumeSessionId`, OR null if resume isn't possible (adapter gone,
 * upstream rejected). When null, the prompt path surfaces the same
 * "not an agent session" error as before — caller knows the row is a
 * ghost.
 *
 * The CLI wires this into the registry by passing in a closure that
 * calls `resolveAgentAdapter(slug)?.startSession({cwd, resumeSessionId})`,
 * which is the same path the gateway's POST /sessions/agent uses.
 */
export type AgentSessionResumer = (input: {
  adapterSlug: string
  cwd: string
  resumeSessionId: string
  /** The full prior descriptor of the row being resumed. Threaded so the
   *  hook can re-resolve billing-auth (mode from `descriptor.auth.mode`,
   *  named profile from `descriptor.accessProfile`, model/route from the
   *  descriptor) exactly as a fresh spawn / `session_restart` does — never
   *  inheriting the daemon's ambient env (the lazy-resume "money bug"). */
  descriptor: SessionDescriptor
  /** MCP servers to re-mount on the resumed session — threaded from the
   *  descriptor's persisted `mcpServers` so the re-spawned agent keeps the
   *  same host-chosen toolset it had on the initial spawn (orchestrator
   *  WP1). Omitted for legacy rows spawned before this was persisted. */
  mcpServers?: AcpMcpServer[]
  /** The posture to start the revived adapter in: the descriptor's current
   *  posture clamped to the caller's ceiling (`restartPosture`). The hook
   *  forwards it to `startSession({ posture })`; absent means the adapter
   *  default. */
  posture?: Posture
  /** Forwarded to the re-spawned adapter's `startSession({ onActivity })`
   *  so the resumed session keeps pulsing `lastActivityAt` the same way
   *  the original spawn did. */
  onActivity?: () => void
}) => Promise<AgentSessionLike | null>

/**
 * Write scope of a session's OS confinement (`agent_start.commandSandboxWrites`).
 * `"workspace"` limits what the adapter process may write to the cwd, the
 * paths the daemon grants it and the OS scratch dirs. Refused (never ignored)
 * with `commandSandbox: "off"`, `sandbox` or `cloud`, with no effective mode,
 * or for an adapter that cannot apply it. On a descriptor it is set at spawn
 * and immutable, and carried by restart, continue-fresh and lazy resume; a
 * caller reads it there to learn the request was applied (a daemon too old to
 * know the field never sets it).
 */
export interface CommandSandboxEcho {
  commandSandboxWrites?: "workspace"
  /**
   * Absolute (or `~/…`) paths closed for read and write whatever else opens
   * them (`agent_start.commandSandboxUnreadable`). Same rules as the write
   * scope: refused, never ignored, where it cannot apply; set at spawn,
   * immutable, carried everywhere; echoed only when really applied.
   */
  commandSandboxUnreadable?: string[]
}
