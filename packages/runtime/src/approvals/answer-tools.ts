/**
 * The two model-callable tools that answer a held request on behalf of its
 * decider: `permissions_respond` (a harness permission) and
 * `workflow_escalation_resolve` (a parked workflow approval, a suspended step
 * or an escalated input).
 *
 * Neither tool ever signs an engine approval (AIP-7: agents never decide).
 * A caller is classified by `answerAuthority`: an agent session with no
 * delegation is refused, an orchestrator answers only inside its own subtree
 * (`isSessionInScope`) and the answer is recorded as a delegated answer, the
 * local operator's own call is recorded the same way.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { SessionsRegistry } from "../sessions/types.js"
import { attestedOperatorOf, namedOperatorOf } from "../sessions/attested-identity.js"
import { contradicts, optionEffect } from "./call-gate/option-effect.js"
import { delegateMayApprove, forgetRuledPermission, ruledPermissionOf } from "./call-gate/ruled-permissions.js"
import type { WorkflowRunner } from "../orchestration/workflow-runner.js"
import { answerAuthority, answerWho, NOT_DELEGATED_RESULT, noteDelegatedAnswer, type AnswerCaller, type DelegatedAnswerDeps } from "./delegated.js"

export interface AnswerToolsContext extends AnswerCaller {
  registry: SessionsRegistry
  /** True when a session is inside the caller's subtree (always true for the operator). */
  isSessionInScope: (sessionId: string) => boolean
  delegatedAnswers?: DelegatedAnswerDeps
}

export function registerPermissionsRespondTool(server: McpServer, ctx: AnswerToolsContext): void {
  const { registry, isSessionInScope, callerScope, callerSessionId } = ctx
  const delegatedAnswers = ctx.delegatedAnswers ?? {}
  server.tool(
    "permissions_respond",
    "Resolve a permission request from `permissions_list` (approve/deny, or `answers` for a " +
      "multi-field question). The agent's turn unblocks with the outcome. " +
      "Details: tool_help {name:\"permissions_respond\"}.",
    {
      id: z.string().describe("Pending permission id from `permissions_list`."),
      decision: z
        .enum(["approve", "deny"])
        .optional()
        .describe(
          "approve → an allow option; deny → a reject option / cancel. Required unless `answers` is given.",
        ),
      answers: z
        .record(
          z.string(),
          z.object({
            selected: z.array(z.string()).optional(),
            text: z.string().optional(),
            value: z.union([z.boolean(), z.number()]).optional(),
          }),
        )
        .optional()
        .describe(
          "Answers to a multi-field question (`question.fields`), keyed by field id. Submits the question.",
        ),
      optionId: z
        .string()
        .optional()
        .describe("Explicit offered optionId, wins over `decision` mapping."),
      scope: z
        .enum(["once", "always"])
        .optional()
        .describe("For approve: prefer allow-always when the request offers it."),
      feedback: z
        .string()
        .optional()
        .describe(
          "Optional free text sent alongside the outcome (e.g. \"reject, but do X " +
            "instead\"). Adapters that support it (mastra-agent suspensions) fold it " +
            "into the tool's resume data.",
        ),
    },
    async input => {
      // An agent session without a delegation never answers; it holds no right to.
      const authority = answerAuthority({ callerScope, callerSessionId })
      if (authority.kind === "refused") return NOT_DELEGATED_RESULT
      // WP6 scoping: a scoped child may only resolve permissions for sessions
      // in its own subtree. Report "not found" for anything out of scope (no
      // information leak about a sibling's pending requests).
      const pending = registry.listPendingPermissions().find(p => p.id === input.id)
      if (!pending || !isSessionInScope(pending.sessionId)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "not_found", message: `no pending permission "${input.id}"` }),
            },
          ],
          isError: true,
        }
      }
      // `decision` and `optionId` that say opposite things are refused, for every caller: the option is what is sent.
      if (contradicts(pending.options ?? [], input)) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "invalid_input", message: `\`decision\` "${input.decision}" and \`optionId\` "${input.optionId}" contradict each other: send one, or two that agree` }) }], isError: true }
      }
      // What answering really does is read from the option that will be sent, never from the word beside it (`call-gate/option-effect.ts`).
      const effect = input.answers !== undefined ? "grant" : optionEffect(pending.options ?? [], { decision: input.decision ?? "approve", ...(input.optionId ? { optionId: input.optionId } : {}), ...(input.scope ? { scope: input.scope } : {}) })
      // A prompt a rule is looking at goes to the responders that rule named: a delegate that is not one of them cannot approve it (a no stays allowed).
      const ruled = ruledPermissionOf(input.id)
      // "Always" makes the harness stop asking, so the rule would not be read again: a delegate grants such a prompt once only.
      if (ruled !== undefined && authority.kind === "delegate" && effect === "grant-always") {
        return { content: [{ type: "text", text: JSON.stringify({ error: "once_only", message: "a rule reserved this request: a delegate can allow it once, never \"always\" (the harness would stop asking and the rule would not be read again)", ...(ruled.state === "ruled" && ruled.rule ? { rule: ruled.rule } : {}) }) }], isError: true }
      }
      if (ruled !== undefined && authority.kind === "delegate" && effect !== "refuse") {
        const mine = authority.sessionId
        const requesterRow = registry.get(pending.sessionId)
        const checked = await delegateMayApprove(ruled, {
          operator: attestedOperatorOf(mine, registry.get(mine)),
          // Proved to GIVE a right (`operator`, `parentOperator`), only named to take one away (`requesterOperator`).
          requesterOperator: namedOperatorOf(pending.sessionId, requesterRow),
          parentOperator: requesterRow?.parentSessionId === undefined ? undefined : attestedOperatorOf(requesterRow.parentSessionId, registry.get(requesterRow.parentSessionId)),
          resolveDelegation: delegatedAnswers.resolveDelegation,
          nowMs: Date.now(),
        })
        if (!checked.ok) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: checked.code, message: checked.message, ...(ruled.state === "ruled" && ruled.rule ? { rule: ruled.rule } : {}) }) }],
            isError: true,
          }
        }
      }
      if (!input.decision && !input.answers) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "invalid_input", message: "pass `decision` or `answers`" }),
            },
          ],
          isError: true,
        }
      }
      const result = await registry.respondPermission(input.id, {
        decision: input.decision ?? "approve",
        ...(input.answers ? { answers: input.answers } : {}),
        ...(input.optionId ? { optionId: input.optionId } : {}),
        ...(input.scope ? { scope: input.scope } : {}),
        ...(input.feedback ? { feedback: input.feedback } : {}),
      })
      if (!result.ok) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: result.error, message: result.message }) }],
          isError: true,
        }
      }
      forgetRuledPermission(input.id)
      const audit = await noteDelegatedAnswer(
        delegatedAnswers,
        authority,
        { kind: "harness-permission", id: input.id, sessionId: result.permission.sessionId },
        result.decision,
      )
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ok: true,
                id: input.id,
                sessionId: result.permission.sessionId,
                decision: result.decision,
                ...(result.optionId ? { optionId: result.optionId } : {}),
                ...audit,
              },
              null,
              2,
            ),
          },
        ],
      }
    },
  )
}

export function registerWorkflowEscalationResolveTool(
  server: McpServer,
  ctx: AnswerToolsContext,
  workflowRunner: WorkflowRunner,
): void {
  const { isSessionInScope, callerScope, callerSessionId } = ctx
  const delegatedAnswers = ctx.delegatedAnswers ?? {}
  server.tool(
    "workflow_escalation_resolve",
      "Provide an external answer to a workflow step that escalated because a " +
      "session asked for human input (policy=escalate), OR resolve a " +
      "workflow run's parked human APPROVAL (`kind: \"approval\"` step): " +
      "pass `approvalId` (from `workflow_status`'s `awaitingApproval`) plus " +
      "`approved` + `who` (+ optional `note`; `approvalId` is required when several approvals are parked), the run resumes on the " +
      "approve/reject branch and the decision is ledgered. OR resume a run " +
      "parked at a `kind: \"suspend\"` step: pass `payload` (from " +
      "`workflow_status`'s `awaitingSuspend`).",
    {
      runId: z.string().describe("Run id."),
      stageIndex: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Stage index containing the escalated step (0-based). Legacy escalate form."),
      stepIndex: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Step index within the stage to resolve (0-based). Legacy escalate form."),
      response: z
        .string()
        .optional()
        .describe("The answer to inject into the awaiting session. Legacy escalate form."),
      approvalId: z
        .string()
        .optional()
        .describe("Parked approval id from `workflow_status`'s `awaitingApproval.approvalId`. Presence selects the approval form."),
      approved: z
        .boolean()
        .optional()
        .describe("Approval form: true → the step's onApprove branch; false → onReject."),
      who: z
        .string()
        .optional()
        .describe("Approval form: who decided (recorded on the run + app ledger). Defaults to \"human\". An orchestrator answer is always recorded as `delegated:<sessionId>`."),
      note: z.string().optional().describe("Approval form: optional free-text note recorded with the decision."),
      // Optional: the approval and escalate forms carry no payload. A
      // required `z.any()` made the SDK reject them with "-32602 ...
      // expected nonoptional at payload" before this handler ran.
      payload: z
        .any()
        .optional()
        .describe("Suspend form: resume payload supplied to the parked `kind: \"suspend\"` step. Presence (not undefined) selects the suspend form; omit it for the approval and escalate forms."),
    },
    async input => {
      const approvalForm =
        input.approvalId !== undefined ||
        input.approved !== undefined ||
        input.note !== undefined
      const suspendForm = input.payload !== undefined
      const authority = answerAuthority({ callerScope, callerSessionId })
      if (authority.kind === "refused") return NOT_DELEGATED_RESULT
      const owner = workflowRunner.status(input.runId)?.callerSessionId
      if (authority.kind === "delegate" && !(owner && isSessionInScope(owner))) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "run_not_found", message: `no workflow run "${input.runId}"` }) }],
          isError: true,
        }
      }

      if (suspendForm && !approvalForm) {
        const result = workflowRunner.resumeSuspend(input.runId, {
          payload: input.payload,
        })
        if (!result.ok) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: result.error, message: result.message }) }],
            isError: true,
          }
        }
        const audit = await noteDelegatedAnswer(
          delegatedAnswers,
          authority,
          { kind: "workflow-suspend", id: input.runId, ...(owner ? { sessionId: owner } : {}) },
          "approve",
        )
        const run = workflowRunner.status(input.runId)
        return {
          content: [
            { type: "text", text: JSON.stringify({ ok: true, runId: input.runId, status: run?.status, ...audit }) },
          ],
        }
      }
      if (approvalForm) {
        if (input.approved === undefined) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "missing_approved",
                  message: "the approval form requires boolean `approved`",
                }),
              },
            ],
            isError: true,
          }
        }
        // A step a rule is looking at goes to the responders that rule named, like a held harness prompt: a delegate that is not one of
        // them cannot approve it, and the session that launched the run never approves its own (a no stays allowed).
        const parked = input.approvalId ?? workflowRunner.status(input.runId)?.awaitingApproval?.approvalId
        const ruledStep = parked === undefined ? undefined : ruledPermissionOf(parked)
        if (ruledStep !== undefined && authority.kind === "delegate" && input.approved) {
          const launcher = workflowRunner.status(input.runId)?.callerSessionId
          const refuse = (error: string, message: string) => ({ content: [{ type: "text" as const, text: JSON.stringify({ error, message, ...(ruledStep.state === "ruled" && ruledStep.rule ? { rule: ruledStep.rule } : {}) }) }], isError: true as const })
          if (launcher !== undefined && launcher === authority.sessionId) return refuse("self_approval", "the session that launched this run cannot approve its own step")
          const mine = authority.sessionId
          const launcherRow = launcher === undefined ? undefined : ctx.registry.get(launcher)
          const checked = await delegateMayApprove(ruledStep, {
            operator: attestedOperatorOf(mine, ctx.registry.get(mine)),
            requesterOperator: launcher === undefined ? undefined : namedOperatorOf(launcher, launcherRow),
            parentOperator: launcherRow?.parentSessionId === undefined ? undefined : attestedOperatorOf(launcherRow.parentSessionId, ctx.registry.get(launcherRow.parentSessionId)),
            resolveDelegation: delegatedAnswers.resolveDelegation,
            nowMs: Date.now(),
          })
          if (!checked.ok) return refuse(checked.code, checked.message)
        }
        const result = workflowRunner.resolveApproval(input.runId, {
          ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
          approved: input.approved,
          who: answerWho(authority, input.who),
          ...(input.note !== undefined ? { note: input.note } : {}),
        })
        if (!result.ok) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: result.error, message: result.message }) }],
            isError: true,
          }
        }
        const audit = await noteDelegatedAnswer(
          delegatedAnswers,
          authority,
          { kind: "workflow-approval", id: input.approvalId ?? input.runId, ...(owner ? { sessionId: owner } : {}) },
          input.approved ? "approve" : "deny",
        )
        const run = workflowRunner.status(input.runId)
        return {
          content: [
            { type: "text", text: JSON.stringify({ ok: true, runId: input.runId, status: run?.status, ...audit }) },
          ],
        }
      }
      if (input.stageIndex === undefined || input.stepIndex === undefined || input.response === undefined) {
        // A run parked at a `kind: "suspend"` step can only resume with a
        // payload: say so instead of listing the escalate form's fields.
        if (workflowRunner.status(input.runId)?.awaitingSuspend !== undefined) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: "missing_payload",
                  message:
                    "this run is parked at a `kind: \"suspend\"` step: resume it with `payload` (from `workflow_status`'s `awaitingSuspend`); pass `payload: null` to resume with no data",
                }),
              },
            ],
            isError: true,
          }
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "missing_fields",
                message:
                  "escalate form requires `stageIndex` + `stepIndex` + `response`; approval form requires `approved` (+ `approvalId`); suspend form requires `payload`",
              }),
            },
          ],
          isError: true,
        }
      }
      workflowRunner.resolve(input.runId, input.stageIndex, input.stepIndex, input.response)
      const audit = await noteDelegatedAnswer(
        delegatedAnswers,
        authority,
        { kind: "workflow-escalation", id: `${input.runId}:${input.stageIndex}:${input.stepIndex}`, ...(owner ? { sessionId: owner } : {}) },
        "approve",
      )
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, ...audit }) }] }
    },
  )
}
