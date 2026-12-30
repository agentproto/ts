/**
 * Typed step algebra for AIP-15 WORKFLOW execution.
 *
 * The AIP-15 manifest leaves the IO-threading (`step.inputs`, `map.over`,
 * `branch.when`, `loop.while`) to a meta-validator — it never pins an
 * expression language. Rather than invent a stringly DSL, this runtime
 * expresses the AIP-16 IO seam as **typed selectors**: each step reads the
 * run-scoped {@link Bindings} (workflow input + every prior step's output, plus
 * the current item inside a `map`) through a plain `(bindings) => value`
 * function. Authoring stays in TypeScript; compiling a declarative manifest's
 * reference strings onto these selectors is a separable follow-up.
 */

import type { DriverHandle, ResolverContext } from "@agentproto/driver"
import type { ToolContext, ToolHandle } from "@agentproto/tool"

/** The run-scoped data every selector reads from. */
export interface Bindings {
  /** The workflow's invocation input. */
  readonly input: unknown
  /** Each completed top-level step's output, keyed by step id. */
  readonly steps: Readonly<Record<string, unknown>>
  /** Present inside a `map` body — the element being processed. */
  readonly item?: unknown
  /** Present inside a `map` body — the element's index. */
  readonly index?: number
  /** AIP-58 §4 Run workspace — present when the host wires
   *  {@link RunWorkflowArgs.workspace}. `$run.workspace` / `{{run.workspace}}`
   *  is a convenience alias for the same absolute path AIP-16 injects as
   *  `$input._workflowFsRoot` — steps may use either. */
  readonly run?: { readonly workspace: string }
}

/** The AIP-16 IO seam: read a value out of the run bindings. */
export type Selector<T> = (bindings: Bindings) => T

/** Run a TOOL contract through the resolver; its output binds under `id`. */
export interface ToolStep<
  TInput = unknown,
  TOutput = unknown,
  TContext extends ToolContext = ToolContext,
> {
  kind: "tool"
  id: string
  tool: ToolHandle<TInput, TOutput, TContext>
  candidates: readonly DriverHandle[]
  /** Derive the tool input from the run bindings. */
  input: Selector<TInput>
  /** Derive the injected per-call context (live capabilities) from bindings. */
  context?: Selector<TContext>
  resolverContext?: ResolverContext
  secrets?: Record<string, string>
  /** Non-secret host environment handed to the driver through `runTool`'s
   *  `hostEnv` - e.g. the owning installed app's resolved data dir as
   *  `AGENTPROTO_APP_DATA_DIR` (AIP-53 data plan). A CLI driver delivers an
   *  entry only when it declares the name in `sandbox.env.pass`; it is never
   *  a `${secrets.*}` source. Omitted ⇒ the driver context carries no
   *  hostEnv. */
  hostEnv?: Record<string, string>
  /** Cache this step's output under the run's cacheKey; only its `input` is hashed
   *  (not `context`/secrets). Default false. */
  cacheable?: boolean
  /** Optional step: when `isRegistered` reports the tool absent as the step
   *  starts, the step succeeds with `{ unavailable: true, tool }` instead of
   *  dispatching, and that result is never cached. Any other failure (a
   *  rejected `isRegistered` included) fails the step. */
  optional?: { isRegistered: (signal?: AbortSignal) => Promise<boolean> }
  /** Hard wall-clock cap for this step's dispatch (driver resolve + execute),
   *  in ms. Bounds a driver that never settles its own promise (e.g. a `kind:
   *  cli` subprocess whose stdio pipe is held open by an orphaned grandchild
   *  process — F45) rather than relying on the driver to self-timeout.
   *  Default {@link DEFAULT_STEP_TIMEOUT_MS} when unset. */
  timeoutMs?: number
}

/** A pure in-run computation (combine / filter / shape) — no tool dispatch. */
export interface TransformStep {
  kind: "transform"
  id: string
  compute: Selector<unknown>
}

/**
 * One item's outcome inside a `map`/`pipeline` run with `onError: "collect"`.
 * Mirrors `Promise.allSettled`'s fulfilled/rejected split so a caller can tell
 * a legitimate `undefined` body output apart from a failure at that index.
 */
export type FanOutOutcome<T = unknown> =
  | { readonly status: "fulfilled"; readonly index: number; readonly value: T }
  | {
      readonly status: "rejected"
      readonly index: number
      readonly item: unknown
      /** `err.message` if the throw was an `Error`, else `String(err)`. */
      readonly error: string
    }
  | {
      /** Never started: either the fan-out's spawn circuit breaker opened
       *  first (see {@link MapStep.maxConsecutiveSpawnFailures}), or the run
       *  was cancelled while earlier items were still in flight. */
      readonly status: "skipped"
      readonly index: number
      readonly item: unknown
      /** `circuit-open: <first error of the failure streak>`, or
       *  `run-cancelled: run cancelled`. */
      readonly reason: string
    }

/**
 * The bound output of a `map`/`pipeline` step run with `onError: "collect"`:
 * every item's outcome, plus the counts a caller needs to answer "how many
 * failed and why" without re-scanning `results`.
 */
export interface TolerantFanOutResult<T = unknown> {
  readonly results: readonly FanOutOutcome<T>[]
  readonly succeeded: number
  readonly failed: number
  /** Items never started because the spawn circuit breaker opened. */
  readonly skipped: number
  /** Set when the breaker opened: the first error of the spawn-failure
   *  streak that tripped it. */
  readonly circuitOpen?: { readonly error: string }
}

/** Default for {@link MapStep.maxConsecutiveSpawnFailures} /
 *  {@link PipelineStep.maxConsecutiveSpawnFailures}. */
export const DEFAULT_MAX_CONSECUTIVE_SPAWN_FAILURES = 3

/** An {@link AgentStep}'s transport-failure retry policy — the same shape as
 *  {@link GateStep.retry}. `initialMs` is the wait before the first retry;
 *  `"exponential"` doubles it on each further one. */
export interface AgentStepRetry {
  maxAttempts: number
  backoff: "fixed" | "exponential"
  initialMs?: number
}

/** What an {@link AgentStep} without its own `retry` gets: two attempts —
 *  one retry after a 1 s pause — so a single dropped connection doesn't fail
 *  a long run. Applies to a session lost mid-turn only, never to a spawn
 *  failure or a completed turn (see {@link AgentStep.retry}). */
export const DEFAULT_AGENT_TRANSPORT_RETRY: Readonly<AgentStepRetry> = Object.freeze({
  maxAttempts: 2,
  backoff: "fixed",
  initialMs: 1_000,
})

/** Default for {@link ToolStep.timeoutMs} / {@link GateStep.timeoutMs} when
 *  the step declares none — 10 minutes. Bounds an otherwise-unbounded `tool`
 *  or `gate` step dispatch (F45). */
export const DEFAULT_STEP_TIMEOUT_MS = 10 * 60 * 1000

/**
 * Run a sub-step once per element of an array, optionally with bounded
 * concurrency. The element + index are exposed to the body via `bindings.item`
 * / `bindings.index`; the collected outputs bind under this step's id.
 */
export interface MapStep {
  kind: "map"
  id: string
  over: Selector<readonly unknown[]>
  /** Max concurrent bodies (default 1 = sequential). */
  parallelism?: number
  body: (item: unknown, index: number, bindings: Bindings) => RunStep
  /**
   * `"throw"` (default): the first item to throw aborts the whole map — the
   * step's output is a bare array, one entry per item, same as before this
   * field existed. `"collect"`: every item runs to completion; the step's
   * output becomes a {@link TolerantFanOutResult} instead of a bare array, so
   * a failure is visible to the caller rather than aborting or getting
   * silently dropped.
   */
  onError?: "throw" | "collect"
  /**
   * `"collect"` only: once this many items IN A ROW fail because an agent
   * step's session could not be spawned ({@link AgentSpawnError}), stop
   * starting new items — the failure is systemic, not per-item. In-flight
   * items finish; every item not yet started is reported skipped
   * (`circuit-open: <first error>`) and the map returns normally. A settled
   * item that isn't a spawn failure resets the streak. Default
   * {@link DEFAULT_MAX_CONSECUTIVE_SPAWN_FAILURES}; `0` disables the breaker.
   * (`"throw"` already stops at the first failure of any kind.)
   */
  maxConsecutiveSpawnFailures?: number
}

/**
 * Run N items through K sequential stage bodies with NO cross-item barrier:
 * each item flows through the stages as its own chain, independent of siblings.
 * Only `concurrency` (max item-chains in flight) is shared. The per-item final
 * output binds under this step's id, ordered by the item's index.
 */
export interface PipelineStep {
  kind: "pipeline"
  id: string
  over: Selector<readonly unknown[]>
  /** Max concurrent item-chains (default: all items at once). */
  concurrency?: number
  /** Ordered stage bodies; each item flows through them in order. `prevOutput`
   *  is the previous stage's output for THIS item (undefined for stage 0). */
  stages: readonly ((
    item: unknown,
    index: number,
    prevOutput: unknown,
    bindings: Bindings,
  ) => RunStep)[]
  /** Same semantics as {@link MapStep.onError}: `"throw"` (default) aborts
   *  the whole pipeline on the first item whose chain throws at any stage;
   *  `"collect"` runs every item's chain to completion and binds a
   *  {@link TolerantFanOutResult} instead of a bare array. */
  onError?: "throw" | "collect"
  /** Same semantics as {@link MapStep.maxConsecutiveSpawnFailures}. */
  maxConsecutiveSpawnFailures?: number
}

/** Run one of two branches based on a predicate over the bindings. */
export interface BranchStep {
  kind: "branch"
  id: string
  cond: Selector<boolean>
  then: readonly RunStep[]
  otherwise?: readonly RunStep[]
  /** The authored step this node was compiled from, when it differs from
   *  `id` — a multi-arm manifest `kind: branch` compiles to a chain of
   *  nodes (`<id>`, `<id>__branch1`, …); skip reports name `<id>`. */
  sourceId?: string
}

/** Repeat a body while a predicate holds, up to a hard iteration ceiling. */
export interface LoopStep {
  kind: "loop"
  id: string
  while: Selector<boolean>
  maxIterations: number
  body: readonly RunStep[]
}

/** Run several independent branches concurrently; outputs bind by branch id. */
export interface ParallelStep {
  kind: "parallel"
  id: string
  branches: readonly { id: string; steps: readonly RunStep[] }[]
}

/**
 * AIP-7 human-in-the-loop gate. The host's injected `approve` callback decides;
 * the chosen `onApprove` / `onReject` sub-steps then run. Default (no callback)
 * auto-approves. The step's own output is `{ approved }`.
 */
export interface ApprovalStep {
  kind: "approval"
  id: string
  prompt: Selector<string>
  /** The card the workflow's author declared for this step (`metadata.agentproto.approvalCards.<step>`), with its `args`
   *  rendered like `prompt`. Absent: the step has no declared card. It adds to the prompt, never replaces it. */
  card?: Selector<ApprovalCardInput>
  approvers?: readonly string[]
  /** Artifacts attached to the approval request (e.g. paths to review). */
  artifacts?: readonly string[]
  /** Give up waiting after this long — the step resolves as REJECTED with
   *  `who: "timeout"` (the host decides; the runtime enforces it). */
  timeoutMs?: number
  /** `cancel`: a timeout cancels the run (AIP-15 `on_timeout`). Absent: it is
   *  a rejection like any other. */
  onTimeout?: "cancel"
  /** Whether this decision ends the workflow (AIP-15 `next: $end`): the steps
   *  after this one are skipped and the run succeeds. Read for a step of the
   *  workflow's own top-level list only. */
  endsWorkflow?: (decision: { approved: boolean; who: string }) => boolean
  onApprove?: readonly RunStep[]
  onReject?: readonly RunStep[]
}

/**
 * Pause until an external event resumes the run. The host's injected `resume`
 * callback supplies the resume payload (bound under this step's id). With no
 * callback the run throws {@link WorkflowSuspendedError} — the durable-suspend
 * path a host persists and re-enters later.
 */
export interface SuspendStep {
  kind: "suspend"
  id: string
  on: readonly string[]
  /** Give up waiting after this many ms (AIP-15 `resume.timeout_ms`). */
  timeoutMs?: number
  /** What a timeout does (AIP-15 `resume.on_timeout`): `fail` (default) fails
   *  the step; `continue` lets the run continue with a `timedOut` marker
   *  bound under the step id. */
  onTimeout?: string
}

/** Run an ordered list of steps as one unit; its output is the last step's. */
export interface GroupStep {
  kind: "group"
  id: string
  steps: readonly RunStep[]
}

/** Run a nested workflow with its own isolated bindings; its output binds here. */
export interface SubworkflowStep {
  kind: "subworkflow"
  id: string
  workflow: RuntimeWorkflow
  /** Input for the child (default: the parent's workflow input). */
  input?: Selector<unknown>
}

/**
 * Harness pinning for an {@link AgentStep}'s spawn (AIP-15 P2) — mirrors
 * `@agentproto/workflow`'s manifest `Harness` block, compiled onto the
 * runtime step. Precedence when a field is also set elsewhere: this block
 * (highest) > the resolved AGENT.md's own frontmatter > `app_run` caller
 * args > the adapter's own default (lowest).
 */
export interface AgentHarness {
  /** Model id override for this spawn. */
  model?: string
  /** Reasoning-effort override for this spawn (adapter-defined vocabulary). */
  effort?: string
  /** Spawn-time role — governs the child's tool-policy disposition. */
  role?: string
  /** Per-spawn tool allowlist. Applied where the resolved adapter supports a
   *  generic per-spawn allowlist mechanism; where it doesn't, the host MUST
   *  record `toolsApplied: false` on the step's output and emit a warning
   *  rather than silently ignoring the field. */
  tools?: readonly string[]
  /** Skill ids auto-mounted into the spawn. */
  skills?: readonly string[]
  /** AGENT.md text for an adapter that declared a real system-prompt
   *  channel — set by the compiler from the agent ref's resolved
   *  `systemPrompt` (never authored in the manifest) and passed by the host
   *  to the spawn as `appendSystemPrompt`, so it never lands in the step's
   *  prompt. Absent ⇒ nothing to deliver this way. */
  systemPrompt?: string
  /** Working directory override for this step's spawn — takes precedence
   *  over {@link AgentStep.cwd} and the run-level `ctx.cwd`. */
  cwd?: string
  /** sha256 (hex) of the `harness.promptFile` this step's prompt was read
   *  from, computed by `@agentproto/workflow-loader` at load time. Absent
   *  when the step's prompt was authored inline. */
  promptSha?: string
  /** AIP-10 corpus knowledge materialized into the step's cwd (under
   *  `.knowledge/`) before the session runs. See
   *  {@link HarnessKnowledgeSelector}. */
  knowledge?: readonly HarnessKnowledgeSelector[]
}

/**
 * One AIP-10 corpus workspace attachment on an {@link AgentStep}'s
 * `harness.knowledge[]` — mirrors `@agentproto/workflow`'s manifest
 * `KnowledgeSelector`, with the `workspace` path already resolved to an
 * absolute path by `@agentproto/workflow-loader` (or authored absolute).
 */
export interface HarnessKnowledgeSelector {
  /** Absolute path to an AIP-10 corpus workspace root. */
  workspace: string
  /** Tags with OR semantics (maps to `resolveKnowledge`'s `query.tags`). */
  anyOf?: readonly string[]
  /** Tags that must ALL be present (post-filter after `anyOf`). */
  allOf?: readonly string[]
  /** Refined-kind filter. */
  kinds?: readonly string[]
  /** Cap on materialized entries after slug-ascending sort. Default 50. */
  maxEntries?: number
  /** Materialization mode — v1 supports only `"files"`. */
  mode?: "files"
  /** Internal — set by `@agentproto/workflow-loader` when a selector string
   *  carries `$…` run-time references that must be resolved against the run
   *  bindings before materialization. Not user-authored; the loader rejects
   *  an authored `deferred`, and resolution strips the flag. */
  deferred?: boolean
}

/** Per-selector materialization record on an agent step's run output. */
export interface KnowledgeAppliedRecord {
  /** The (absolute) corpus workspace root the selector resolved against. */
  workspace: string
  /** Entries matching the selector after allOf + kind filtering. */
  matched: number
  /** Entries actually written (≤ matched, after the `maxEntries` cap). */
  written: number
}

/**
 * Where an {@link AgentStep}'s session runs when not on the host: a sandbox
 * provider slug (e.g. `"local"`, `"e2b"`) or an inline AIP-36 SandboxSpec-like
 * object (`{ provider, config, env?, … }`). This runtime stays structural —
 * the injected {@link AgentSessionHost} interprets the value (the daemon host
 * forwards it to the same sandbox boot path `agent_start.sandbox` uses).
 */
export type AgentSandboxRef = string | { provider: string; [k: string]: unknown }

/**
 * An ordered placement ladder for an {@link AgentStep}: `{ ladder: Rung[] }`,
 * each rung a `sandbox` (provider slug or inline spec) plus optional `model` /
 * `access` / `preflight` / `turnRetry` overrides. The host tries rung 1 and
 * moves down when a box cannot be placed. Structural here, like
 * {@link AgentSandboxRef}: the injected {@link AgentSessionHost} validates the
 * shape (the daemon host forwards it to `agent_start.placement`).
 */
export interface AgentPlacementRef {
  ladder: Array<{ sandbox: AgentSandboxRef; [k: string]: unknown }>
}

/**
 * A `turnRetry` policy for an {@link AgentStep}'s session (the same input
 * `agent_start.turnRetry` takes). `null` is the explicit opt-out. Structural:
 * the host validates and resolves it.
 */
export type AgentTurnRetryRef = { on: string[]; [k: string]: unknown } | null

/**
 * The minimal structural contract {@link AgentStep.outputSchema} must
 * satisfy — exactly the `safeParse` shape `execAgentStep` consumes (never
 * `.parse`, `._def`, or any other zod-specific member). A real zod
 * `ZodType` satisfies this automatically (structural typing — zod's own
 * `SafeParseReturnType` is a superset of this shape), so a TS-authored step
 * can still pass a zod schema directly. `compileAgentStep` additionally
 * builds one of these from a WORKFLOW.md-authored JSON Schema object (ajv
 * `validateAgainstJsonSchema`-backed) for the declarative manifest path,
 * where `outputSchema` is plain JSON Schema, not a zod instance.
 */
export interface OutputSchemaLike {
  safeParse(value: unknown):
    | { success: true; data: unknown }
    | { success: false; error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] } }
  /** Set by `compileAgentStep`'s declarative (WORKFLOW.md) path to the raw
   *  JSON Schema object it wrapped — lets F27's prompt-affordance render the
   *  EXACT schema text instead of re-deriving it from the `safeParse`
   *  closure. Absent on a TS-authored zod schema (rendered via
   *  `z.toJSONSchema` instead — see `describeOutputSchemaForPrompt`). */
  jsonSchema?: unknown
}

/** The login or key a host chose for a step whose agent leaves its harness to the machine (a reference, never a secret): the host resolves it when it starts the session, as it does for a session started outside a workflow. An empty object means "the user's configured defaults only". */
export interface AgentStepAuth {
  mode?: "subscription" | "api-key"
  source?: string
}

/** Named billing credential for an {@link AgentStep}'s spawn. */
export interface AgentStepAccess {
  /** Single named auth profile. Superseded by {@link profileRefs}. */
  profileRef?: string
  /** Ordered candidate profiles; the runtime picks the first eligible one. */
  profileRefs?: string[]
}

/**
 * Spawn or reuse an agent session and send it a prompt, waiting for the
 * turn to complete. The host injects an {@link AgentSessionHost} — this
 * runtime has no knowledge of concrete session registries or event buses.
 */
export interface AgentStep {
  kind: "agent"
  id: string
  /** Adapter slug to spawn a NEW session. Omit to reuse via sessionRef. */
  adapter?: Selector<string> | string
  /** Reuse an earlier AgentStep's spawned session, by that step's id. Inside
   *  a `map`/`pipeline` body, a `{{index}}` placeholder resolves to the
   *  current item index — `"review[{{index}}]"` names the session THIS item's
   *  `review` step spawned (the host indexes every fan-out spawn under its
   *  `stepKey`, `<stepId>[<index>]`), where a bare `"review"` would resolve to
   *  whichever item spawned last. */
  sessionRef?: string
  /** Model id override for this spawn — same semantics as `agent_start.model`
   *  (a literal string or a per-run selector resolving to one; `undefined` ⇒
   *  unchanged behaviour, the adapter keeps its default). Forwarded to the
   *  spawn through the harness slot; an explicit `harness.model` pinning
   *  (AIP-15 P2) still wins. Only meaningful with `adapter`; ignored on a
   *  `sessionRef` reuse. */
  model?: Selector<string> | string
  /** Named billing credential(s) for this spawn — same semantics as
   *  `agent_start.access`. Only meaningful with `adapter`; ignored on a
   *  `sessionRef` reuse (the reused session keeps its own profile). */
  access?: Selector<AgentStepAccess | undefined> | AgentStepAccess
  /** The login or key the host chose for this step (see {@link AgentStepAuth}); set by agent-ref resolution, not authored. */
  auth?: AgentStepAuth
  /** Gateway/route override for this spawn, e.g. `"openrouter"` — same
   *  semantics as the gateway half of `agent_start.route`. Only meaningful
   *  with `adapter`; ignored on a `sessionRef` reuse. */
  route?: Selector<string | undefined> | string
  /** Working directory for this spawn. Omit to fall back to the run-level `ctx.cwd`. */
  cwd?: Selector<string>
  /** Run this step's session inside a sandbox instead of on the host — a
   *  provider slug or inline spec (see {@link AgentSandboxRef}), or a selector
   *  resolving to one (`undefined` ⇒ host spawn, same as omitting the field).
   *  Only meaningful when `adapter` is set (a `sessionRef` reuse inherits the
   *  referenced session's placement). Hosts without sandbox support MUST fail
   *  the spawn loudly rather than silently running on the host. */
  sandbox?: Selector<AgentSandboxRef | undefined> | AgentSandboxRef
  /** Place this step's session with an ordered ladder of sandboxes (see
   *  {@link AgentPlacementRef}) instead of a single `sandbox`; a selector
   *  resolving to `undefined` ⇒ no ladder. Mutually exclusive with `sandbox`
   *  (the host refuses a spawn carrying both). Only meaningful when `adapter`
   *  is set. Hosts without placement support MUST fail the spawn loudly. */
  placement?: Selector<AgentPlacementRef | undefined> | AgentPlacementRef
  /** Automatic turn-retry policy for this step's session (see
   *  {@link AgentTurnRetryRef}), host or sandbox. A selector resolving to
   *  `undefined` ⇒ the host default; `null` opts the session out. Only
   *  meaningful when `adapter` is set. */
  turnRetry?: Selector<AgentTurnRetryRef | undefined> | AgentTurnRetryRef
  /** Prompt to send. */
  prompt: Selector<string>
  policy?:
    | { awaiting: "auto-allow"; prompt: string }
    | { awaiting: "escalate"; webhookUrl?: string; timeoutMs?: number }
    | { awaiting: "fail" }
  /** Validate the session's final message against this schema; re-prompt on
   *  mismatch. A zod `ZodType` (TS-authored steps) or anything else
   *  satisfying {@link OutputSchemaLike} (a WORKFLOW.md-authored JSON
   *  Schema object compiles into one of these — see `compileAgentStep`). */
  outputSchema?: OutputSchemaLike
  /** Re-prompt-and-retry attempts on schema mismatch before failing. Default 2. */
  maxRetries?: number
  /** Re-spawn on a TRANSPORT failure, up to `maxAttempts` total attempts —
   *  the same shape as {@link GateStep.retry}. Only a failure that is the
   *  session's plumbing, never its content, is retried: the spawn rejected
   *  ({@link AgentSpawnError}), or the session died before its FIRST turn
   *  ended (the host threw an error marked `transport: true`, e.g.
   *  {@link AgentSessionLostError} for a killed session or a closed ACP
   *  connection). A step whose turn completed — including one that then
   *  failed its `outputSchema` re-prompts, or died during one — is never
   *  retried, nor is a cancelled run or a `sessionRef` reuse (there is no
   *  fresh session to spawn). Each retry spawns a NEW session with the same
   *  resolved prompt, cwd and harness, in the same run workspace.
   *  Unset ⇒ {@link DEFAULT_AGENT_TRANSPORT_RETRY} (one retry), and then
   *  for a session lost mid-turn ONLY — a spawn failure is usually
   *  deterministic (bad cwd, missing adapter), so it is re-spawned past only
   *  when the step declares `retry` itself. `maxAttempts: 1` disables it. */
  retry?: AgentStepRetry
  /** Cache this step's output under the run's cacheKey; the resolved prompt +
   *  adapter + model + sessionRef are hashed. Default false — most agent steps have
   *  side effects. */
  cacheable?: boolean
  /** Manifest-declared adapter option id → value, forwarded to a NEW spawn's
   *  `startSession({ options })` — e.g. mastra-agent's `agent` option, set by
   *  {@link CompileWorkflowOptions.agentRefs} resolution when this step's
   *  declarative `agent.ref` names an app-scoped agent. Only meaningful with
   *  `adapter`; ignored on a `sessionRef` reuse. */
  options?: Record<string, boolean | number | string>
  /** Harness pinning for this step's spawn. See {@link AgentHarness}. */
  harness?: AgentHarness
  /** The resolved agent manifest's declared `tools` (AGENT.md `tools:`), set
   *  by {@link CompileWorkflowOptions.agentRefs} resolution. Forwarded to the
   *  host's `spawn` so it can mount its own tool gateway scoped to this list
   *  (names the gateway doesn't serve — harness-native tools — match
   *  nothing). Unset ⇒ the agent declared no tools list. Only meaningful
   *  with `adapter`; ignored on a `sessionRef` reuse. */
  agentTools?: readonly string[]
  /** What the spawned harness cannot honour of the resolved agent manifest
   *  (set by {@link CompileWorkflowOptions.agentRefs} resolution). Forwarded
   *  to the host's `spawn`, which surfaces them as harness warnings on the
   *  session — never a silent drop. */
  agentWarnings?: readonly string[]
  /** The resolved agent manifest limits the harness's own built-in tools —
   *  none, or web search only (set by {@link CompileWorkflowOptions.agentRefs}
   *  resolution). Forwarded to the host's `spawn`, which starts the harness
   *  that way or fails the step. */
  agentNativeTools?: "none" | "web-search"
}

/**
 * AIP-58 §4 Run workspace — declare a file under the run workspace
 * (`$run.workspace` / `_workflowFsRoot`) as a run artifact: hashed, sized,
 * and copied into the host's `artifactsDir` (`<runsRoot>/<runId>/artifacts/`).
 * Bound output (and the value passed to {@link RunWorkflowArgs.onArtifact})
 * is the resulting {@link ArtifactEntry}.
 *
 * Cache-aware when the run has `cache`/`cacheKey` wired (independent of any
 * `cacheable` flag — there is none on this step; declaring the same key/path
 * again under the same cacheKey is always cheap to re-verify): a hit COPIES
 * the previously-cached file forward from its original `artifactsDir` into
 * THIS run's own — never shares a directory across runs (AIP-58 §4 "two runs
 * MUST NEVER share a workspace") — so a step declaring an artifact from a
 * cache-hit-replayed upstream step still works. See `run-workflow.ts`'s
 * `case "artifact"` for the exact mechanics.
 */
export interface ArtifactStep {
  kind: "artifact"
  id: string
  /** Artifact key — identifies this artifact for `workflow_artifact_get`/
   *  `workflow_publish`. Its on-disk filename under `artifactsDir` is
   *  `path`'s own basename (sanitized), not the key — see {@link
   *  ArtifactEntry.path} — unless another key's file shares the same
   *  basename, in which case the key disambiguates it (F42). */
  key: Selector<string> | string
  /** Path to the source file. Relative to `$run.workspace`; MUST resolve
   *  inside it (an absolute path or a `..`-escaping relative one throws). */
  path: Selector<string> | string
  contentType?: Selector<string> | string
}

/**
 * AIP-58 §4/§1 `ArtifactEntry` — one run-scoped copy of a declared output
 * file. `path` is `"artifacts/<basename>"` (F42: the declared source file's
 * OWN basename, sanitized — e.g. `outputsFiles.pdf: {path: transcript.pdf}`
 * ⇒ `artifacts/transcript.pdf` — keeping the extension, unlike the bare key),
 * relative to the RUN WORKSPACE ROOT (`<runsRoot>/<runId>/`, the parent of
 * `$run.workspace` itself) — never the original in-workspace location the
 * file was read from. Two keys whose files share a basename get the SECOND
 * one's name prefixed with its own sanitized key instead (deterministic,
 * never a silent overwrite) — always read `path` back rather than assuming
 * `artifacts/<key>` or `artifacts/<basename(path)>`.
 */
export interface ArtifactEntry {
  key: string
  path: string
  sha256: string
  size: number
  stepId: string
  contentType?: string
}

/**
 * `kind: "gate"` — run a shell command through the host's subprocess runner
 * as a deterministic pass/fail check (AIP-15 P3 / AIP-17). Exit code 0 is a
 * pass; any other code is a failure. Bound output is `{ ok, exitCode, report
 * }`; `report` is the process' stdout (if it parses as JSON) or the file at
 * `reportPath` (relative to `cwd`), parsed as JSON.
 */
export interface GateStep {
  kind: "gate"
  id: string
  command: string
  /** Command arguments. Each element (selector or string) resolves per-run
   *  against the bindings: a LEADING `$input|$item|$steps.<id>|$index` token
   *  (AIP-16 prefix grammar) resolves and any trailing text is appended
   *  verbatim (`"$input.bookDir/knowledge"` → `"<resolved>/knowledge"`); a
   *  string that is exactly a ref resolves to that value's string form;
   *  `$$…` stays a literal `$`; a ref that resolves to nothing (or a `$…`
   *  string that opens no known ref token) throws naming the step and the
   *  arg index. */
  args?: readonly (Selector<string> | string)[]
  /** Working directory. Selector form resolves per-run. A string may carry
   *  the same leading-`$…` ref rule as `args` (leading token + trailing
   *  text, `$$` escape, unresolvable ref throws). The RESOLVED cwd is made
   *  absolute: absolute stays absolute; relative (incl. `.`) resolves
   *  against the run's own `ctx.cwd` — never the daemon process cwd.
   *  Omit for the run's `ctx.cwd`. */
  cwd?: Selector<string> | string
  /** Path (relative to `cwd`), of a JSON report file, consulted when stdout
   *  doesn't itself parse as JSON. */
  reportPath?: string
  /** Hard wall-clock cap for a single command invocation, in ms. Default
   *  {@link DEFAULT_STEP_TIMEOUT_MS} when unset — a gate's subprocess is
   *  never left to run unbounded (F45). */
  timeoutMs?: number
  /** Non-secret host environment (e.g. the owning installed app's data dir as
   *  `AGENTPROTO_APP_DATA_DIR`), merged over the inherited env in the gate's
   *  subprocess. Omitted ⇒ the subprocess inherits the daemon env unchanged. */
  hostEnv?: Record<string, string>
  /** Re-run on a failing exit code, up to `maxAttempts` (default 1 = no
   *  retry — a single attempt, fail immediately on a non-zero exit). */
  retry?: {
    maxAttempts: number
    backoff: "fixed" | "exponential"
    initialMs?: number
  }
  /** Re-prompt-and-rerun on a failing attempt, BEFORE each retry after the
   *  first: send the named prior {@link AgentStep}'s session (resolved via
   *  {@link AgentSessionHost.resolveByLabel}, the same lookup a `sessionRef`
   *  reuse uses) a prompt with this gate's last report injected, wait for
   *  its turn, then re-run the gate command. */
  onFail?: {
    reprompt: string
    with?: Record<string, unknown>
  }
}

/** One gate command invocation's raw result — before report resolution. */
export interface GateCommandResult {
  exitCode: number
  stdout: string
  stderr: string
  timedOut?: boolean
}

/** Host-injectable subprocess runner for {@link GateStep}. Undefined ⇒ the
 *  runtime's own `node:child_process`-backed default. */
export type GateCommandRunner = (spec: {
  command: string
  args: readonly string[]
  cwd: string
  timeoutMs?: number
  /** Extra environment merged over the inherited one (see {@link GateStep.hostEnv}). */
  env?: Record<string, string>
  /** The run's cancel signal — a cancelled run kills an in-flight gate
   *  command's child process the same way it kills an agent step's session.
   *  A host-injected runner should pass this through to its own subprocess
   *  spawn (e.g. `child_process.execFile`'s `signal` option) so the process
   *  is signalled, not merely orphaned. */
  signal?: AbortSignal
}) => Promise<GateCommandResult>

/** One `kind: "gate"` command attempt's outcome, reported as it happens
 *  (every attempt, not just the last) — the `gate-report` lifecycle event. */
export interface GateReportEvent {
  stepId: string
  ok: boolean
  exitCode: number
  report: unknown
  attempt: number
}

/** One transport-failure retry of a `kind: "agent"` step, reported right
 *  before the fresh session is spawned — the `step.retrying` event. */
export interface AgentRetryEvent {
  stepId: string
  /** The attempt that is about to start (2 for the first retry). */
  attempt: number
  maxAttempts: number
  /** The failed attempt's error message. */
  error: string
  /** The failed attempt's session, when it got far enough to have one. */
  sessionId?: string
  /** How long the runtime waits before spawning the next attempt. */
  delayMs: number
}

/** What a declarative agent-step's `agent.ref` resolves to — the adapter to
 *  spawn under plus any adapter options that pick which concrete agent runs
 *  (e.g. mastra-agent's `agent` option, an emitted AGENT.md path). Built by
 *  the host from its own app-install state; the compiler only consumes it. */
export interface AgentRefResolution {
  /** Adapter slug to spawn (e.g. "mastra-agent"). */
  adapter: string
  /** Adapter option id → value merged onto the compiled step's `options`. */
  options?: Record<string, boolean | number | string>
  /** AGENT.md's declared `model` — the compiled step's DEFAULT when the
   *  step itself sets none (a step-level `model:` still wins). Forwarded
   *  through the same `harness.model` channel a step-level `model` uses. */
  model?: string
  /** What the host chose for an agent that leaves its harness to the machine:
   *  the auth profile, and the turn-retry policy of the preset behind the
   *  choice. They are the compiled step's `access` / `turnRetry` when the step
   *  sets none of its own and still spawns this adapter. */
  access?: AgentStepAccess
  auth?: AgentStepAuth
  /** The model the host chose together with {@link adapter}: the step's model only while it spawns that adapter (another adapter would reject it). AGENT.md's own {@link model} stays a cross-adapter default. */
  hostModel?: string
  turnRetry?: AgentTurnRetryRef
  /** Set when the agent cannot be resolved on this machine but no step is known to use it (a subworkflow hides the graph): compiling a step that references it fails with this message; any other step is unaffected. */
  unavailable?: string
  /** AGENT.md's declared `tools` (string ids only) — becomes the compiled
   *  step's {@link AgentStep.agentTools}. */
  tools?: readonly string[]
  /** Becomes the compiled step's {@link AgentStep.agentNativeTools}. */
  nativeTools?: "none" | "web-search"
  /** AGENT.md's declared `skills` (string ids only), for an adapter that can
   *  load them — the compiled step's `harness.skills` when the step pins
   *  none of its own. */
  skills?: readonly string[]
  /** The AGENT.md rendered as instructions (body + persona + boundaries +
   *  traits) for an adapter that does NOT consume the manifest itself —
   *  prepended to the step's prompt. Absent when `options` already hands
   *  the adapter the manifest (mastra-agent's `agent` path) OR when the
   *  adapter declared a real system-prompt channel (then `systemPrompt`
   *  carries the text instead — never both). */
  instructions?: string
  /** The AGENT.md rendered as instructions for an adapter that declared a
   *  real system-prompt channel (AIP-45 manifest `systemPrompt`) — becomes
   *  the compiled step's {@link AgentHarness.systemPrompt} and reaches the
   *  spawn through `startSession({ appendSystemPrompt })` rather than as a
   *  prompt prefix. Never set together with `instructions`. */
  systemPrompt?: string
  /** What `adapter` cannot honour of the manifest — becomes the compiled
   *  step's {@link AgentStep.agentWarnings}. */
  warnings?: readonly string[]
}

/**
 * The element generics on `ToolStep` are erased to `any` so heterogeneous
 * steps (different contracts, different input/output/context types) coexist in
 * one `steps[]` array — per-step type safety is enforced where each step is
 * authored, not at the collection level. Same contravariant-function-position
 * constraint `@agentproto/driver`'s `implementations[]` works around (TS
 * issue #21534); tightening the union to `ToolStep<unknown, …>` rejects a
 * concrete `ToolStep<MarketSearchInput, …>` on the zod `ZodType<T>` variance.
 */
export type RunStep =
  | ToolStep<any, any, any>
  | TransformStep
  | MapStep
  | PipelineStep
  | BranchStep
  | LoopStep
  | ParallelStep
  | ApprovalStep
  | SuspendStep
  | GroupStep
  | SubworkflowStep
  | AgentStep
  | GateStep
  | ArtifactStep

/** One `outputsFiles.<key>` declaration carried onto a compiled
 *  {@link RuntimeWorkflow} — the AIP-16 file contract, amended with
 *  `required` (AIP-58 §4). `path` MAY use the `<runId>`/`<workflowId>`/
 *  `<isoDate>` interpolation tokens AIP-16 names (`<toolId>` is not
 *  resolvable at the workflow level and is left literal). */
export interface OutputsFileContract {
  path: string
  /** `true`: missing when the run's steps finish ⇒ `failed { code:
   *  "missing-artifact" }` (AIP-58 §4/§10). Absent (the default) or `false`
   *  ⇒ advisory only — a `console.warn`, the run still succeeds (mirrors
   *  `StepRecord.hint`'s "advisory, never load-bearing" posture; matches the
   *  AIP-58 V3 vector's own note: "with required absent or false, the same
   *  scenario would be a warning"). */
  required?: boolean
  contentType?: string
}

export interface RuntimeWorkflow {
  id: string
  description?: string
  steps: readonly RunStep[]
  /**
   * Cleanup steps that ALWAYS run once `steps` ends — succeeded, failed, or
   * cancelled (they run without the abort signal). They see the same
   * bindings (a step that never ran is simply absent). A failing `finally`
   * step fails an otherwise-successful run; after a failed or cancelled run
   * the original outcome wins and the cleanup error is only reported.
   */
  finally?: readonly RunStep[]
  /** Pick the run's final output (default: the last top-level step's output). */
  output?: Selector<unknown>
  /** AIP-16 `outputsFiles` (as amended by AIP-58 §4) — checked ONCE, after
   *  every top-level step finishes successfully. See {@link OutputsFileContract}
   *  and `run-workflow.ts`'s `checkOutputsFiles`. */
  outputsFiles?: Readonly<Record<string, OutputsFileContract>>
  /**
   * `false` ⇒ no step anywhere in this workflow reuses another step's session
   * (`sessionRef`), so each top-level step's sessions are released as soon as
   * that step finishes instead of being held until the run ends (a run parked
   * on an approval would otherwise keep every finished step's session live).
   * Omitted/`true` ⇒ the conservative default: release at run end.
   */
  reusesSessions?: boolean
  /**
   * `true` ⇒ a run of this workflow that a host restart interrupted is
   * retried automatically when the host comes back (the host's `retry`:
   * completed steps are replayed, the interrupted step onward runs again).
   * Only for workflows whose steps are safe to run again: dry-run plans, and
   * apply steps that re-check every entry right before touching it.
   */
  resumeOnRestart?: boolean
}

/** A human/host decision on one approval request. `who` records WHO decided
 *  ("human", "timeout", "cancelled", …); `note` is optional free text. */
export interface ApprovalDecision {
  approved: boolean
  who: string
  note?: string
}

/** One declared card value, rendered like the step's `prompt`. A reference that does not resolve is not guessed: `available: false`. */
export type ApprovalCardArg = { available: true; value: string } | { available: false }

/**
 * What the author of a workflow declared for the card of an approval step. `declaration` is the author's own block, as written
 * (the host reads it tolerantly); `args` are the values it names, resolved against the run so far.
 */
export interface ApprovalCardInput {
  declaration: Readonly<Record<string, unknown>>
  args: Readonly<Record<string, ApprovalCardArg>>
  /** How many values the declaration names beyond the ones in `args` (the runtime keeps a bounded number): the host says so. */
  omitted?: number
}

export interface ApprovalRequest {
  /** The workflow that CONTAINS the step: a subworkflow's step names the child, never the parent. */
  workflowId: string
  stepId: string
  prompt: string
  approvers: readonly string[]
  artifacts?: readonly string[]
  /** The step's declared card, when its workflow declares one. */
  card?: ApprovalCardInput
  /** The step's `timeoutMs` when set — the host may enforce it itself; the
   *  runtime's default when the host doesn't is to wait forever. */
  timeoutMs?: number
  /** `cancel`: when `timeoutMs` elapses the host cancels the run as well as
   *  answering `{ approved: false, who: "timeout" }`. */
  onTimeout?: "cancel"
}

export interface ResumeRequest {
  stepId: string
  on: readonly string[]
  /** The step's `timeout_ms`; the host owns the timer. On expiry it resolves
   *  with {@link SUSPEND_TIMED_OUT}. */
  timeoutMs?: number
  /** The step's `on_timeout`. */
  onTimeout?: string
}

/** Resolve a {@link RunWorkflowArgs.resume} hook with this when the step's
 *  `timeout_ms` elapsed before a matching event arrived. */
export const SUSPEND_TIMED_OUT: unique symbol = Symbol.for("agentproto.workflow.suspend-timed-out") as never

/**
 * AIP-58 §3(a) explicit signal, recorded by the host when the step's own
 * session calls `run.requestInput` before its turn ends. Passed to
 * {@link RunWorkflowArgs.onInputRequired} to durably suspend the step.
 */
export interface InputRequiredRequest {
  stepId: string
  prompt: string
  schema?: Record<string, unknown>
}

export interface AgentSessionHost {
  /** Spawn a new agent session and return its id. A `sandbox` ref asks the
   *  host to run the session inside that sandbox (provider slug or inline
   *  spec); hosts that can't MUST throw rather than silently spawn on the
   *  host. */
  spawn(
    adapter: string,
    opts: {
      cwd?: string
      workspaceSlug?: string
      stepId?: string
      sandbox?: AgentSandboxRef
      /** Placement ladder for this spawn (see {@link AgentStep.placement}). */
      placement?: AgentPlacementRef
      /** Turn-retry policy for this spawn (see {@link AgentStep.turnRetry}). */
      turnRetry?: AgentTurnRetryRef
      /** Adapter option id → value for this spawn (see {@link AgentStep.options}). */
      options?: Record<string, boolean | number | string>
      /** Harness pinning for this spawn (see {@link AgentStep.harness}). */
      harness?: AgentHarness
      /** Named billing credential(s) for this spawn (see {@link AgentStep.access}). */
      access?: AgentStepAccess
      /** The host-chosen login or key (see {@link AgentStep.auth}). */
      auth?: AgentStepAuth
      /** Gateway/route override for this spawn (see {@link AgentStep.route}). */
      route?: string
      /** The agent manifest's declared tools (see {@link AgentStep.agentTools}). */
      agentTools?: readonly string[]
      /** See {@link AgentStep.agentWarnings}. */
      agentWarnings?: readonly string[]
      /** See {@link AgentStep.agentNativeTools}. */
      agentNativeTools?: "none" | "web-search"
      /** Run-unique key of the spawning step when it runs inside a
       *  `map`/`pipeline` item: `stepId[<index>]`, the same key the run's step
       *  hooks report. Absent outside a fan-out (the key is then `stepId`). */
      stepKey?: string
    },
  ): Promise<string>
  /**
   * The run is done with a session it spawned: end it (if still live) and
   * archive it. Called once per spawned session — when its `map`/`pipeline`
   * item settles, else when the run itself ends (ok or error) — never
   * earlier, so a later step's `sessionRef` can still reuse it. The session's
   * id stays on the step's output. Best-effort: a throw is swallowed.
   */
  releaseSession?(sessionId: string): Promise<void>
  /** Send a prompt to an existing session and wait for its turn to end. */
  sendPromptAndWait(sessionId: string, prompt: string): Promise<void>
  /** Look up a session by the step id that spawned it (for sessionRef reuse). */
  resolveByLabel(stepId: string): string | undefined
  /** Handle an awaiting-input policy for a session. */
  onAwaitingInput?(sessionId: string, policy: AgentStep["policy"]): Promise<void>
  /**
   * AIP-58 §3(a) explicit signal: consume (and clear) a pending
   * `run.requestInput` recorded for this session — checked by
   * {@link AgentStep} execution right after a turn ends, before the
   * outputSchema retry loop (and again inside it, after every reprompt).
   * `undefined` when no request is pending. Optional: a host that omits
   * this never suspends a step on this signal — the outcome rule's other
   * branches (missing-output / vacuous success) still apply.
   */
  takeInputRequest?(sessionId: string): { prompt: string; schema?: Record<string, unknown> } | undefined
  /** Return the session's final assistant message text (for outputSchema validation). */
  readFinalMessage?(sessionId: string): Promise<string>
  /** Current cumulative cost (USD) of a session, for run-level budgeting. */
  readCostUsd?(sessionId: string): Promise<number>
  /** Emit a harness-warning for a session — the pass-through channel behind
   *  the AIP-15 "never silently ignore" `session:harness-warning` event (used
   *  by the runtime for `harness.knowledge` empty matches, reason
   *  `knowledge-empty`). Optional: hosts without an event bus omit it and
   *  the runtime degrades to the run-record entry alone. */
  emitHarnessWarning?(input: {
    sessionId: string
    warnings: readonly string[]
    label?: string
  }): void
}

/** One journal entry: a cached step output plus the hash of the inputs that produced it. */
export interface StepCacheEntry {
  output: unknown
  resolvedInputHash: string
  /** Set only by a `kind: "artifact"` step (see {@link ArtifactStep}): the
   *  absolute `artifactsDir` this entry's file was copied into when first
   *  cached. A hit in a LATER run (a different `artifactsDir`, since AIP-58
   *  §4 forbids two runs sharing a workspace) copies the file forward from
   *  here into the new run's own `artifactsDir` instead of re-declaring it. */
  artifactsDirAtCache?: string
  /** Set only for a cacheable `tool`/`agent` step (see `hashResolvedInputs`/
   *  `buildCacheEntry` in `run-workflow.ts`) whenever the host wires a run
   *  workspace: the absolute `$run.workspace` / `_workflowFsRoot` path this
   *  entry was cached under. A hit in a LATER run (a different workspace —
   *  AIP-58 §4 forbids two runs sharing one) rewrites `output`'s path
   *  strings from here onto the new run's own, and relocates
   *  {@link workspaceFiles} the same way. */
  workspaceAtCache?: string
  /** Workspace-relative files/directories (under {@link workspaceAtCache})
   *  this entry's `output` pointed at and that existed on disk when the
   *  entry was written — copied forward into a later cache-hit run's own
   *  workspace so a downstream step reading one of these paths finds the
   *  bytes there too, not just in the original (by-then-gone) run's. */
  workspaceFiles?: readonly string[]
}

/** Opt-in journal for cacheable steps. Host-injected; file-backed in the runtime. */
export interface StepCache {
  /** Look up a step's journal entry by its namespaced key. */
  get(stepCacheKey: string): Promise<StepCacheEntry | undefined>
  /** Write/overwrite a step's journal entry. */
  set(stepCacheKey: string, entry: StepCacheEntry): Promise<void>
}

/** Extra context passed to `onStepStart`/`onStepComplete`. */
export interface StepHookInfo {
  /** The step's output was replayed from the {@link StepCache} journal —
   *  it was not executed (no spawn, no tool dispatch) this run. */
  cached?: boolean
}

/** Why `onStepSkipped` fired. */
export interface StepSkippedInfo {
  /** `"branch-not-taken"`: the step sits in an untaken `branch` arm.
   *  `"circuit-open"`: a `map`/`pipeline` item never started because the
   *  fan-out's spawn circuit breaker opened
   *  ({@link MapStep.maxConsecutiveSpawnFailures}). `"run-cancelled"`: a
   *  `map`/`pipeline` item never started because the run was cancelled
   *  (`RunWorkflowArgs.signal` aborted) while earlier items were still in
   *  flight. */
  reason: "branch-not-taken" | "circuit-open" | "run-cancelled"
  /** Id of the authored step whose decision skipped the step — the `branch`
   *  step, or (circuit-open/run-cancelled) the `map`/`pipeline` step. */
  branchId: string
  /** `"circuit-open"`: the first error of the spawn-failure streak that
   *  tripped the breaker. `"run-cancelled"`: a fixed "run cancelled" message. */
  message?: string
}

/** What `onStepFailed` reports. */
export interface StepFailedInfo {
  /** `err.message` if the throw was an `Error`, else `String(err)`. */
  error: string
}

export interface RunWorkflowArgs {
  workflow: RuntimeWorkflow
  input?: unknown
  signal?: AbortSignal
  /** Decide an {@link ApprovalStep}. Default: auto-approve. May return a bare
   *  boolean (equivalent to `{approved, who: "host"}`) or a full
   *  {@link ApprovalDecision} recording who decided. */
  approve?: (req: ApprovalRequest) => boolean | ApprovalDecision | Promise<boolean | ApprovalDecision>
  /** Supply a {@link SuspendStep}'s resume payload. Default: throw + suspend. */
  resume?: (req: ResumeRequest) => unknown | Promise<unknown>
  /**
   * AIP-58 §3(a)/§5 outcome rule: suspend an {@link AgentStep} that
   * signalled `run.requestInput` (see
   * {@link AgentSessionHost.takeInputRequest}), resolving with the resume
   * payload once an external event supplies one. The runtime sends that
   * payload (JSON) as the step's next prompt to the SAME session and
   * re-applies the outcome rule — the step may suspend again, fail
   * `missing-output`, or succeed. Default (undefined) ⇒
   * {@link AgentInputRequiredError} throws instead, the same
   * no-hook-supplied shape {@link WorkflowSuspendedError} uses for
   * {@link SuspendStep}.
   */
  onInputRequired?: (req: InputRequiredRequest) => unknown | Promise<unknown>
  /** Host-injected agent session runtime. Undefined ⇒ {@link AgentStep} throws. */
  agents?: AgentSessionHost
  /** Working directory for spawned agent sessions. */
  cwd?: string
  /** Workspace slug for spawned agent sessions. */
  workspaceSlug?: string
  /** AIP-58 §4 Run workspace — absolute path to this run's own scratch
   *  directory (AIP-16's `_workflowFsRoot`), exposed to steps as
   *  `$run.workspace` / `{{run.workspace}}`. Undefined ⇒ the `run` binding
   *  and `kind: "artifact"` steps are unavailable. */
  workspace?: string
  /** AIP-58 §4 — absolute path to this run's `artifacts/` directory. Required
   *  alongside `workspace` for a `kind: "artifact"` step (or a declared
   *  `RuntimeWorkflow.outputsFiles`) to run. */
  artifactsDir?: string
  /** This run's id — used only to interpolate the `<runId>` token in a
   *  declared `outputsFiles.<key>.path` (AIP-16). Purely informational
   *  otherwise. */
  runId?: string
  /** Called once per {@link ArtifactEntry} recorded — by a `kind: "artifact"`
   *  step, or by the end-of-run `outputsFiles` check — cache hit or fresh. */
  onArtifact?: (entry: ArtifactEntry) => void
  /** Run-level cost ceiling (USD). Once the summed cost of spawned sessions
   *  reaches this, the next AgentStep spawn fails with `budget_exceeded`. */
  maxTotalCostUsd?: number
  /** Opt-in journal cache for cacheable steps. Undefined ⇒ caching disabled. */
  cache?: StepCache
  /** Namespacing label for this run's cache lookups (the workflow_start cacheKey).
   *  Both `cache` and `cacheKey` must be set for any caching to happen. */
  cacheKey?: string
  /** Called when a step begins execution (before spawn/prompt). A cacheable
   *  step replayed from the journal still fires this, with `info.cached`. */
  onStepStart?: (stepId: string, info?: StepHookInfo) => void
  /** Called when a step completes execution, with its output — `info.cached`
   *  when the output was replayed from the journal instead of executed. */
  onStepComplete?: (stepId: string, output: unknown, info?: StepHookInfo) => void
  /** Called for every step in a `branch` arm that was NOT taken, once the
   *  branch decides — the step will not run this time. Only statically-known
   *  steps are reported (a `map`/`pipeline`/`subworkflow` step under the arm
   *  reports its own id, not its body's); a step id that also sits in the
   *  taken path is never reported. */
  onStepSkipped?: (stepId: string, info: StepSkippedInfo) => void
  /** Called when a step inside a tolerant (`onError: "collect"`) `map`/
   *  `pipeline` item throws — the item is recorded as rejected and the run
   *  goes on, so this is the only signal the failing step gets. `stepId` is
   *  the innermost step that threw, indexed like `onStepStart`'s. A throw
   *  that fails the run is NOT reported here (the run's own failure is). */
  onStepFailed?: (stepId: string, info: StepFailedInfo) => void
  /** Host-injectable subprocess runner for `kind: "gate"` steps. Undefined ⇒
   *  the runtime's own `node:child_process`-backed default. */
  runGateCommand?: GateCommandRunner
  /** Called once per `kind: "gate"` command attempt (every attempt, not just
   *  the last) — the `gate-report` lifecycle event. */
  onGateReport?: (ev: GateReportEvent) => void
  /** Called before each transport-failure retry of a `kind: "agent"` step
   *  (see {@link AgentStep.retry}) — never for the first attempt. */
  onAgentRetry?: (ev: AgentRetryEvent) => void
}

export interface WorkflowRunResult {
  output: unknown
  bindings: Bindings
}
