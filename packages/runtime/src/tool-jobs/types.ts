/**
 * Shared contract of the tool-call detach feature (docs/design/tool-call-detach.md).
 *
 * Types and constants only, no behaviour. The pure modules (`detach-config.ts`,
 * `report.ts`), the registry (`registry.ts`), the session-side wiring and the
 * MCP wrapper all import from here, so none of them depends on another's
 * implementation.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Lower bound of `afterMs`, in ms. */
export const AFTER_MS_MIN = 1_000
/** Upper bound of `afterMs`, in ms. Keeps the detached result inside an MCP
 *  client's own timeout (about 60 s). */
export const AFTER_MS_MAX = 45_000
/** How long a settled tool job and its result file are kept (24 h). */
export const TOOL_JOB_RETENTION_MS = 24 * 60 * 60 * 1_000
/** A session may hold at most this many open (running, detached) jobs; past
 *  that a call stays synchronous (resolution `reason: "job-cap"`). */
export const MAX_OPEN_TOOL_JOBS_PER_SESSION = 16
/** Settled jobs of one session are held this long, then sent as one prompt. */
export const REPORT_BATCH_WINDOW_MS = 2_000
/** Prefix of every tool job id: `tj_` followed by 8 lowercase hex digits. */
export const TOOL_JOB_ID_PREFIX = "tj_"
/** `_meta` key a client that identified its session may send per call. */
export const DETACH_META_KEY = "io.agentproto/detach"
/** Prompt `source` of a report: `tool-job:<jobId>`. */
export const TOOL_JOB_SOURCE_PREFIX = "tool-job:"

// ---------------------------------------------------------------------------
// Detach modes and resolution
// ---------------------------------------------------------------------------

/** `auto`: race the tool against `afterMs`, detach if still running.
 *  `never`: synchronous. `always`: return the detached result at once. */
export type DetachMode = "auto" | "never" | "always"

export interface DetachSetting {
  mode: DetachMode
  /** Threshold in ms, clamped to [AFTER_MS_MIN, AFTER_MS_MAX]. Ignored for
   *  `never`, and `always` uses 0. Omitted: the next layer's, else the host
   *  default's. */
  afterMs?: number
}

/** Host default of this slice: detach is off unless a layer above opts in.
 *  (The design's final target is `auto`; that flip is slice 4.) */
export const HOST_DETACH_DEFAULT: Readonly<Required<DetachSetting>> = Object.freeze({ mode: "never", afterMs: 15_000 })

/** Which layer decided a resolution. `floor` means the call is in the hard
 *  `never` set (design section 6). */
export type DetachLayer = "floor" | "call" | "meta" | "session" | "config" | "builtin" | "host" | "run-no-wait"

/** Why a call is held synchronous by the floor (or by a cap). */
export type DetachFloorReason =
  | "no-caller"
  | "tool-job-tool"
  | "approval-resolution"
  /** A job-launcher tool that answers at once with an id (never detached itself). */
  | "job-submit"
  | "agent-task"
  | "input-required"
  | "ui-resource"
  | "output-schema"
  | "job-cap"
  /** The caller cannot be woken by a prompt (not an agent session the daemon runs). */
  | "unwakeable-caller"
  /** This mount does not expose `tool_job_get` to the caller, so a job id would be unreadable. */
  | "no-job-tools"

/** What the wrapper knows about a call when it resolves the mode. */
export interface DetachResolveInput {
  /** Canonical target id (`agentproto/<name>`, `<alias>/<tool>`, `app:<id>/<tool>`). */
  targetId: string
  /** Bare tool name as registered (`mcp_imported_call`). */
  tool: string
  /** The target the call really addresses, for the config layer only: `<alias>/<tool>` for
   *  `mcp_imported_call`, `app:<appId>/<tool>` for `app_tool_call` and
   *  for an exposed app tool. Matched before `targetId` by the config layer and the built-in
   *  table; the floor keeps matching `targetId`. */
  configTargetId?: string
  /** The caller session id; absent means nobody can be woken. */
  callerSessionId?: string
  /** The call's arguments (without `detach`), read only by the run-tool predicate of
   *  `BUILTIN_DETACH_RUN_TOOLS` (design 2.2). Absent: treated as `{}`. */
  args?: Record<string, unknown>
  /** The call's own `detach` argument (design 2.4). Layer 1. */
  callArg?: DetachMode
  /** `_meta["io.agentproto/detach"]` of the request. Same rank as `callArg`,
   *  consulted after it. */
  meta?: DetachMode | DetachSetting
  /** The session's `detach` spawn option. Layer 2. */
  session?: DetachSetting
  /** `tools.detach`, keyed by target id, trailing `*` allowed. Layer 3. */
  config?: Readonly<Record<string, DetachSetting>>
  /** `tools.detachDefault`. Layer 5. Absent: {@link HOST_DETACH_DEFAULT}. */
  hostDefault?: DetachSetting
  /** The call is answered as an MCP task (AIP-78). */
  answeredAsTask?: boolean
  /** The tool declares an `outputSchema`. */
  hasOutputSchema?: boolean
  /** The result is known to carry `_meta.ui`. Usually checked only after the
   *  fact; kept for tools that declare a UI resource up front. */
  hasUiResult?: boolean
  /** The call is answered by the human gate with an `InputRequiredResult`. */
  inputRequired?: boolean
  /** Open jobs the caller already holds (for the 16-job cap). */
  openJobCount?: number
  /** The daemon can wake the caller with a prompt. `false` forces synchronous. Absent: assumed. */
  callerWakeable?: boolean
  /** The mount exposes `tool_job_get` to the caller. `false` forces synchronous. Absent: assumed. */
  jobToolsAvailable?: boolean
}

/** A built-in entry of the run table (design 2.2): `setting` applies only when `waits(args)` is true. */
export interface DetachRunTool {
  setting: DetachSetting
  /** True when this call waits for a run to end. Throwing counts as false. */
  waits: (args: Record<string, unknown>) => boolean
}

export interface DetachResolution {
  mode: DetachMode
  /** Effective threshold in ms (0 for `always`, ignored for `never`). */
  afterMs: number
  layer: DetachLayer
  /** Set when `layer` is `floor`, or when a cap forced `never`. */
  reason?: DetachFloorReason
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

export type ToolJobStatus = "running" | "done" | "failed" | "cancelled" | "timed-out"

/** Why a job did not end in `done`. `host-restart`: the daemon stopped while
 *  the job was running (found at boot). `session-killed`: its caller or owner
 *  was killed. */
export type ToolJobFailureReason = "error" | "host-restart" | "session-killed" | "cancelled" | "timed-out"

/** The persisted and in-memory record of one tool job. */
export interface ToolJob<T = unknown> {
  /** `tj_<8 hex>`. */
  id: string
  status: ToolJobStatus
  callerSessionId: string
  /** Bare tool name. */
  tool: string
  /** Canonical target id. */
  targetId: string
  /** Arguments after redaction (secrets scrubbed by the caller of `start`). */
  args?: Record<string, unknown>
  /** ISO 8601, when the handler started. */
  startedAt: string
  /** Pid of the daemon process that owns a running job, so a boot sweep of another process on the
   *  same home directory leaves it alone. */
  ownerPid?: number
  /** ISO 8601, when the call was returned to the caller as detached. Absent
   *  while the call is still synchronous. */
  detachedAt?: string
  /** ISO 8601, when the job settled. */
  endedAt?: string
  result?: T
  /** Set after a cancel or a session kill: did the handler really end (`true`), or does the tool
   *  ignore its abort signal and may still be running (`false`)? `"unknown"`: the work runs on an
   *  upstream server (an imported tool) that only receives an advisory cancel. Absent: not
   *  cancelled, or not known yet. */
  stopped?: boolean | "unknown"
  /** The stored `result` was cut to its first characters (it was over the size cap). */
  resultTruncated?: boolean
  error?: string
  failureReason?: ToolJobFailureReason
  /** Short display label for the waiting-on views (`mcp_imported_call crm/export`). */
  label?: string
}

/** The result a detached call hands back (design 2.3), identical for every tool. */
export interface DetachedResult {
  detached: true
  jobId: string
  tool: string
  /** ISO 8601. */
  startedAt: string
  hint: string
}

/** Text of {@link DetachedResult.hint}. */
export const DETACHED_HINT =
  "Still running. You will be prompted with the result when it settles. Keep working; do not poll. tool_job_get reads it on demand."

/** Input of `ToolJobRegistry.start`. */
export interface ToolJobStartInput {
  callerSessionId: string
  tool: string
  targetId: string
  args?: Record<string, unknown>
  label?: string
  /**
   * The handler. It receives the job's own abort signal (never the request's):
   * `cancel`, session kill and the boot sweep abort it. It is the job's
   * promise; the registry does not retry it.
   */
  run: (signal: AbortSignal) => Promise<unknown>
}

/** Listener called once per job, after it settled and its record was stored. */
export type ToolJobSettleListener = (job: ToolJob) => void

/** What the wrapper (executor C) and the session wiring (executor B) call. */
export interface ToolJobRegistry {
  /** Start `run` as a job. The job is in memory only until {@link markDetached}.
   *  `promise` is the run itself (resolves with its result, rejects with its
   *  error), so the wrapper can race it against `afterMs`. `settled` resolves
   *  after the job settled, its record was stored and its settle listeners ran
   *  (including a silent session-kill settle). */
  start(input: ToolJobStartInput): { job: ToolJob; promise: Promise<unknown>; settled: Promise<ToolJob> }
  /** The call was returned as detached: write the durable `running` record at
   *  `<agentprotoHome>/tool-jobs/<id>.json` and count the job as open.
   *  Resolves once the record is on disk, so the id is durable before the
   *  caller learns it. A job that already settled is written in its final
   *  state and reported at once. */
  markDetached(id: string): Promise<ToolJob | undefined>
  /** The run finished before detach: forget the job, leave no file, fire no
   *  settle listener. Safe to call on a job that already detached (no-op). */
  drop(id: string): void
  get(id: string): ToolJob | undefined
  /** Jobs of one caller, newest first. Includes settled jobs still retained. */
  listByCaller(callerSessionId: string, opts?: { openOnly?: boolean }): ToolJob[]
  /** Detached jobs of a session that are still `running`. */
  openJobs(callerSessionId: string): ToolJob[]
  openCount(callerSessionId: string): number
  /** Abort the job's signal and settle it `cancelled`. `false` when unknown
   *  or already settled. */
  cancel(id: string, reason?: string): boolean
  /** Settle a running job `timed-out` and abort its signal (wait family,
   *  slice 2). `false` when unknown or already settled. */
  timeOut(id: string, reason?: string): boolean
  /** Abort a caller's open jobs, settling them `cancelled` with failure reason
   *  `session-killed`, WITHOUT reporting (the caller is gone). Returns how many were settled. */
  cancelAllForCaller(callerSessionId: string): number
  /** The caller was superseded by a successor row (restart, migrate, continue-fresh): hand its jobs
   *  over. Moves every job of `from` that is still running (detached or not yet detached) plus the
   *  settled jobs named in `alsoIds` (their report is still waiting): `callerSessionId`, the per-caller
   *  open set and the durable record. Returns the ids moved; `onCallerMoved` listeners run after. */
  moveCaller(from: string, to: string, alsoIds?: Iterable<string>): string[]
  /** Called once per job `moveCaller` moved, with the caller it left. Returns an unsubscribe function. */
  onCallerMoved(listener: (job: ToolJob, fromSessionId: string) => void): () => void
  /** Called after a detached job settled (done, failed, cancelled, timed-out)
   *  and its record was stored. Returns an unsubscribe function. */
  onSettle(listener: ToolJobSettleListener): () => void
  /** Boot: every record on disk still `running` is settled `failed` with
   *  `failureReason: "host-restart"`, then listeners are called (so the
   *  callers are told). Returns the settled jobs. */
  sweepAtBoot(): Promise<ToolJob[]>
  /** Read a retained job from disk when it is no longer in memory. */
  read(id: string): Promise<ToolJob | undefined>
  /** The retained jobs of one caller found on disk (settled ones survive a restart), newest first. */
  listStored(callerSessionId: string): Promise<ToolJob[]>
  /** Record, and persist, whether a cancelled job's work really stopped. */
  markStopped(id: string, stopped: boolean | "unknown"): Promise<void>
}

// ---------------------------------------------------------------------------
// Report delivery
// ---------------------------------------------------------------------------

/** Options of one report delivery. Mirrors `registry.enqueuePrompt`'s option
 *  names (`sessions/registry-interface.ts`). */
export interface ReportDeliverOptions {
  /** `tool-job:<jobId>` of the newest job in the batch. */
  source: string
  /** `tool-job:<sessionId>`. */
  coalesceKey: string
  /** Always true: a busy session parks the report in its prompt queue. */
  queue: true
  /**
   * Called when a batch is parked while an earlier one waits under the same
   * `coalesceKey`. Receives the text of the waiting item (a string when it
   * was one, else undefined) and returns the text that replaces it. The port
   * ADAPTS this to `enqueuePrompt`'s real callback, which receives the whole
   * `QueuedPrompt` and must return `{ message, digest }`: the adapter reads
   * `existing.message`, calls this, and fills `digest` with
   * `{ entries: [], omitted: 0 }`.
   */
  merge: (existingText: string | undefined, incomingText: string) => string
}

/** What the report module needs from the session layer. Implemented by
 *  executor B on top of the sessions registry. */
export interface ReportDeliveryPort {
  deliver(sessionId: string, text: string, opts: ReportDeliverOptions): Promise<void>
  /** True while the session awaits the answer to a structured question. */
  hasPendingQuestion(sessionId: string): boolean
  /** Subscribe to "the session's pending question was answered or dropped".
   *  Returns an unsubscribe function. The report module flushes a held batch. */
  onQuestionResolved(listener: (sessionId: string) => void): () => void
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

/**
 * Data an open job contributes to the `waitingOn` views. Executor B adds the
 * kind `tool-job` to `SessionWaitRef` (`sessions/status.ts`) and builds one
 * entry per open job from this:
 * `{ kind: "tool-job", target: { type: "job", id }, label, since }`.
 */
export interface ToolJobWaitingOnEntry {
  kind: "tool-job"
  target: { type: "job"; id: string }
  /** `ToolJob.label`, else the tool name. */
  label: string
  /** `ToolJob.detachedAt`. */
  since: string
}

/** Build the waiting-on entry of an open job. */
export function toolJobWaitingOn(job: ToolJob): ToolJobWaitingOnEntry {
  return {
    kind: "tool-job",
    target: { type: "job", id: job.id },
    label: job.label ?? job.tool,
    since: job.detachedAt ?? job.startedAt,
  }
}
