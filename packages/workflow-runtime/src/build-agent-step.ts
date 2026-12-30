/**
 * Shared `AgentStep` construction — the one place that applies AgentStep's
 * defaults (`policy` → `{ awaiting: "fail" }`, a literal `prompt` wrapped as
 * a `Selector`). Used by both `compileWorkflow`'s declarative `kind:"agent"`
 * step and `@agentproto/runtime`'s `translateStages` (the `workflow_start` /
 * `WorkflowRunner` path), so the two authoring surfaces stay byte-identical
 * instead of drifting apart.
 */

import type {
  AgentHarness,
  AgentPlacementRef,
  AgentSandboxRef,
  AgentStep,
  AgentStepAccess,
  AgentStepAuth,
  AgentTurnRetryRef,
  Bindings,
  Selector,
} from "./types.js"

export interface AgentStepFields {
  /** A literal prompt string, or a per-run selector (declarative manifest
   *  steps resolve `$steps.*` refs into one before calling this). */
  prompt: string | Selector<string>
  adapter?: Selector<string> | string
  /** See {@link AgentStep.cwd}. */
  cwd?: Selector<string>
  model?: Selector<string> | string
  access?: Selector<AgentStepAccess | undefined> | AgentStepAccess
  auth?: AgentStepAuth
  route?: Selector<string | undefined> | string
  sessionRef?: string
  sandbox?: AgentSandboxRef
  /** See {@link AgentStep.placement}. */
  placement?: Selector<AgentPlacementRef | undefined> | AgentPlacementRef
  /** See {@link AgentStep.turnRetry}. */
  turnRetry?: Selector<AgentTurnRetryRef | undefined> | AgentTurnRetryRef
  cacheable?: boolean
  policy?: AgentStep["policy"]
  outputSchema?: AgentStep["outputSchema"]
  maxRetries?: number
  /** See {@link AgentStep.retry}. */
  retry?: AgentStep["retry"]
  options?: Record<string, boolean | number | string>
  harness?: AgentHarness
  agentTools?: readonly string[]
  agentWarnings?: readonly string[]
  agentNativeTools?: "none" | "web-search"
}

/** Build a runtime {@link AgentStep} from field values, applying the same
 *  defaults everywhere: `policy` defaults to `{ awaiting: "fail" }`. */
export function buildAgentStep(id: string, fields: AgentStepFields): AgentStep {
  const prompt = fields.prompt
  return {
    kind: "agent",
    id,
    ...(fields.adapter !== undefined ? { adapter: fields.adapter } : {}),
    ...(fields.cwd !== undefined ? { cwd: fields.cwd } : {}),
    ...(fields.model !== undefined ? { model: fields.model } : {}),
    ...(fields.access !== undefined ? { access: fields.access } : {}),
    ...(fields.auth !== undefined ? { auth: fields.auth } : {}),
    ...(fields.route !== undefined ? { route: fields.route } : {}),
    ...(fields.sessionRef !== undefined ? { sessionRef: fields.sessionRef } : {}),
    ...(fields.sandbox !== undefined ? { sandbox: fields.sandbox } : {}),
    ...(fields.placement !== undefined ? { placement: fields.placement } : {}),
    ...(fields.turnRetry !== undefined ? { turnRetry: fields.turnRetry } : {}),
    ...(fields.cacheable ? { cacheable: true } : {}),
    ...(fields.options !== undefined ? { options: fields.options } : {}),
    prompt: typeof prompt === "function" ? prompt : ((_b: Bindings) => prompt),
    policy: fields.policy ?? { awaiting: "fail" as const },
    ...(fields.outputSchema !== undefined ? { outputSchema: fields.outputSchema } : {}),
    ...(fields.maxRetries !== undefined ? { maxRetries: fields.maxRetries } : {}),
    ...(fields.retry !== undefined ? { retry: fields.retry } : {}),
    ...(fields.harness !== undefined ? { harness: fields.harness } : {}),
    ...(fields.agentTools !== undefined ? { agentTools: fields.agentTools } : {}),
    ...(fields.agentWarnings !== undefined ? { agentWarnings: fields.agentWarnings } : {}),
    ...(fields.agentNativeTools !== undefined ? { agentNativeTools: fields.agentNativeTools } : {}),
  }
}
