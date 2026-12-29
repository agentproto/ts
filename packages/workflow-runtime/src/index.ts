/**
 * @agentproto/workflow-runtime — the AIP-15 step-walker.
 *
 * Executes a typed step graph (tool / map / branch / loop / transform) over
 * `@agentproto/driver` `runTool`, threading each step's output into a
 * run-scoped binding bag (the AIP-16 IO seam, expressed as typed selectors).
 * Framework-only: it knows nothing about any specific tool or domain — those
 * are catalogue declarations injected as `candidates`.
 */

export {
  runWorkflow,
  WorkflowSuspendedError,
  WorkflowCancelledError,
  AgentInputRequiredError,
  StepOutcomeError,
  AgentSpawnError,
  AgentSessionLostError,
  isAgentTransportFailure,
  MissingArtifactError,
} from "./run-workflow.js"
export {
  DEFAULT_AGENT_TRANSPORT_RETRY,
  DEFAULT_MAX_CONSECUTIVE_SPAWN_FAILURES,
  DEFAULT_STEP_TIMEOUT_MS,
  SUSPEND_TIMED_OUT,
} from "./types.js"
export {
  compileWorkflow,
  WorkflowCompileError,
  resolveRef,
  resolveRefPrefixed,
  resolveValue,
  interpolateTemplate,
  evalPredicate,
  type CompileWorkflowOptions,
} from "./compile-workflow.js"
export { compileWorkflowManifest } from "./load-workflow.js"
export {
  normalizeWorkflowInputsSchema,
  validateWorkflowInput,
  applyWorkflowInputDefaults,
  isCompilableJsonSchema,
  validateAgainstJsonSchema,
  type WorkflowInputValidation,
  type SchemaValidationIssue,
} from "./validate-input.js"
export { buildAgentStep, type AgentStepFields } from "./build-agent-step.js"
export {
  materializeKnowledge,
  resolveKnowledgeSelectors,
  type MaterializedKnowledge,
} from "./knowledge.js"
export { NodeFsPort } from "./node-fs-port.js"
export type {
  Bindings,
  Selector,
  RunStep,
  ToolStep,
  TransformStep,
  MapStep,
  PipelineStep,
  FanOutOutcome,
  TolerantFanOutResult,
  BranchStep,
  LoopStep,
  ParallelStep,
  ApprovalStep,
  SuspendStep,
  GroupStep,
  SubworkflowStep,
  AgentStep,
  AgentStepAccess,
  AgentStepAuth,
  AgentHarness,
  OutputSchemaLike,
  HarnessKnowledgeSelector,
  KnowledgeAppliedRecord,
  GateStep,
  GateCommandResult,
  GateCommandRunner,
  GateReportEvent,
  AgentRetryEvent,
  AgentStepRetry,
  AgentRefResolution,
  AgentSandboxRef,
  AgentPlacementRef,
  AgentTurnRetryRef,
  AgentSessionHost,
  ArtifactStep,
  ArtifactEntry,
  OutputsFileContract,
  StepCache,
  StepCacheEntry,
  StepHookInfo,
  StepSkippedInfo,
  StepFailedInfo,
  RuntimeWorkflow,
  RunWorkflowArgs,
  ApprovalRequest,
  ApprovalCardArg,
  ApprovalCardInput,
  ApprovalDecision,
  ResumeRequest,
  InputRequiredRequest,
  WorkflowRunResult,
} from "./types.js"
