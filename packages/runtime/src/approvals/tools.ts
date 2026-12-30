/**
 * MCP tools over the approvals engine (`engine.ts`):
 *   approval_request / approval_get / approval_wait / approval_consume / approval_cancel
 *
 * Model-visible (no `_meta.ui.visibility` restriction) — an agent may
 * request and consume, never decide. Registered unconditionally on the
 * root `/mcp` server (`index.ts`); a spawned session identifies itself via
 * `callerSessionId` (the same `?callerSessionId=` plumbing
 * `registerCommandTools` uses), an unidentified caller is the operator —
 * mirrors `task-tools.ts`'s "root /mcp endpoint is operator context" rule,
 * except here a daemon-spawned session's self-ref MCP connection DOES
 * carry an identity, so it gets `{sessionId}` instead of always falling
 * back to the operator.
 */

import { followsPreviewConvention } from "@agentproto/reach"
import { isWithheldFor, mayReadByReach, seenBy, withheld } from "./isolated-view.js"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { nativeTarget } from "../permissions/target-id.js"


import { CREATED_TOOL_APPROVAL_KIND, describeCreatedToolApproval } from "../tools/create-tool-tool.js"
import { jsonTolerant } from "../json-tolerant.js"
import { ApprovalError, type ApprovalApprover, type ResponderStepRecord } from "./types.js"
import { personalFromCaller, refuseDaemonOnlyFields } from "./request-intake/caller-fields.js"
import { newOperationId } from "./request-intake/operation-id.js"
import { installedCallGate } from "./call-gate/installed.js"
import { installedResumption } from "./resumption/installed.js"
import { cappedExpiresAt, describeRequestableTarget } from "./requestable-targets.js"
import { loadConfig } from "../config/config.js"
import { resolveMode, toolModesFromConfig } from "../tool-mode/index.js"
import { approvalCardResourceUri } from "./card.js"
import type { ApprovalsEngine } from "./engine.js"
import { registerDelegatedDecideTool } from "./delegate-tool.js"
import { createSuperseding, type SupersedeOutcome } from "./supersede.js"
import { applyRulesChange, registerRulesProposeTool, settleRulesChange } from "./rules-change/index.js"
import type { RulesChangeHooks } from "./rules-change/engine-glue.js"
import { defaultApprovalsHomeDir } from "./store.js"
import { createApprovalWaitAdapter } from "./wait-adapter.js"
import { isWaitRelease, registerWaitAdapter } from "../tool-jobs/wait-adapters.js"
import type { ApprovalRecord, ApprovalRequester, DelegateCaller } from "./types.js"

export interface RegisterApprovalToolsOptions {
  /** Absent → the tools register but answer a structured "approvals engine
   *  not available" error (handshake-safe, same convention as
   *  `registerTaskTools`). */
  engine?: ApprovalsEngine
  /** `?callerSessionId=` on this `/mcp` connection — set when the caller is
   *  a daemon-spawned session using its self-ref `mcpServers` entry. Absent
   *  ⇒ the operator (a human driving the daemon directly, or an
   *  unidentified client). */
  callerSessionId?: string
  /** The daemon workspace. Needed to raise a `created_tool_call` approval:
   *  its title and preview are generated from the tool's files there, never
   *  taken from the caller. Absent ⇒ that kind is refused. */
  workspace?: string
  /** Present only on a surface whose profile asks for `approval_decide_delegated`:
   *  resolves a session's recorded identity (operator ref, model). */
  delegate?: (sessionId: string) => DelegateCaller | undefined
  /** The session a valid session token on this connection was minted for.
   *  `approval_decide_delegated` needs it to equal `callerSessionId`. */
  credentialSessionId?: string
  /** The approver pinned for a target in `tools.modes`, or `undefined` for a
   *  human. Defaults to reading the daemon configuration. Tests inject it. */
  approverOfTarget?: (target: string) => Promise<ApprovalApprover | undefined> | ApprovalApprover | undefined
  /** The operator the daemon attested for a session. With it, `approval_rules_propose` is offered; without it the tool is not registered. */
  operatorOf?: (sessionId: string) => string | undefined
  /** The approvals state directory (where the seal lives). Defaults to the daemon's own. */
  rulesStateDir?: string
}

/** What the engine runs for a rules proposal (`ApprovalsEngineOptions.rulesChange`): the application after the owner's yes, and the settling of one a stop interrupted. */
export const rulesChangeApplier = (stateDir?: string): RulesChangeHooks => ({
  apply: (record, payload, proof) => applyRulesChange({ stateDir: stateDir ?? defaultApprovalsHomeDir() }, record, payload, proof),
  settle: (record, payload) => settleRulesChange({ stateDir: stateDir ?? defaultApprovalsHomeDir() }, record, payload),
})

/** `tools.modes[target]` by exact key: `approve` with approver `agent` or `any` hands the
 *  request to a delegate; absent, `auto` or `bypass` leaves it to a human. Never approves. */
export function approverFromConfigObject(cfg: unknown, target: string): ApprovalApprover | undefined {
  const resolved = resolveMode(toolModesFromConfig(cfg), target, "session")
  if (resolved?.mode !== "approve") return undefined
  return resolved.approver === "agent" || resolved.approver === "any" ? resolved.approver : undefined
}

async function approverFromConfig(target: string): Promise<ApprovalApprover | undefined> {
  const cfg = await loadConfig().catch(() => undefined)
  return cfg === undefined ? undefined : approverFromConfigObject(cfg, target)
}

type McpTextResult = { content: Array<{ type: "text"; text: string }> }

function jsonContent(payload: unknown): McpTextResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] }
}

/** The advisory returned (with the request still accepted) for a free-form preview. */
export const PREVIEW_CONVENTION_WARNING =
  'preview does not follow the { summary, sections } convention; it was accepted and rendered as readable text. ' +
  'Expected shape: { summary: "one-line summary", sections: [{ title: "Section title", text: "Section body" }] } ' +
  '(optional: links: [{ label, url }] with https urls, attachments, presentation: "native" | "webview").'

/** Only include `_meta.ui.resourceUri` while the approval is still
 *  pending — once decided the card resource is no longer re-registered on
 *  a fresh `/mcp` connection (see `index.ts`'s per-request loop), so
 *  advertising it past that point would point at a resource that may 404. */
function withCardMeta(record: ApprovalRecord): Record<string, unknown> {
  return {
    ...record,
    ...(record.status === "pending"
      ? { _meta: { ui: { resourceUri: approvalCardResourceUri(record.id) } } }
      : {}),
  }
}

/** Largest serialized payload `approval_get` returns inline. Past it the
 *  payload comes back as a string cut at this length, flagged by
 *  `payloadTruncated`; `contentSha256` still covers the full payload. */
export const APPROVAL_GET_PAYLOAD_MAX_CHARS = 64_000

/** The pinned payload, read from `<id>/payload.json`, plus its sha256 (the
 *  record's `payloadHash`). Never logged: a payload may hold personal data. */
function withPayload(engine: ApprovalsEngine, record: ApprovalRecord): Record<string, unknown> {
  const out: Record<string, unknown> = { ...withCardMeta(record), contentSha256: record.payloadHash }
  const payload = engine.getPayload(record.id)
  if (payload === undefined) return { ...out, payloadAvailable: false }
  const text = JSON.stringify(payload)
  if (text.length <= APPROVAL_GET_PAYLOAD_MAX_CHARS) return { ...out, payload, payloadAvailable: true }
  return {
    ...out,
    payload: text.slice(0, APPROVAL_GET_PAYLOAD_MAX_CHARS),
    payloadAvailable: true,
    payloadTruncated: true,
    payloadChars: text.length,
  }
}

export function registerApprovalTools(server: McpServer, opts: RegisterApprovalToolsOptions): void {
  const { engine, callerSessionId, workspace } = opts
  const requester = (): ApprovalRequester => (callerSessionId ? { sessionId: callerSessionId } : { operator: true })
  // What the stored request really does, so the caller is never promised a re-prompt that will not come.
  // A repeat finds a request that may carry no wake, or one for another session; the shared
  // `claude-desktop` name is not a conversation, and a caller with no session is not anyone to wake.
  const wakeReport = (record: ApprovalRecord, reused: boolean): { wakeSet: boolean; wakeReason?: string } => {
    const woken = callerSessionId !== undefined && record.wake?.sessionId === callerSessionId
    if (woken) return { wakeSet: true }
    return { wakeSet: false, wakeReason: reused ? "reused_request_not_waking_this_session" : callerSessionId === undefined ? "unidentified" : "shared_identity" }
  }
  // A change to a request of an app this caller cannot reach is refused before the engine is asked.
  const refusedForApp = (id: string): boolean => { const r = engine?.get(id); return r !== undefined && isWithheldFor(r, mayReadByReach) }
  const notAvailable = jsonContent({ error: "approvals engine not available" })
  /** What `approval_wait` returns for a record: also what a detached wait settles its job with. */
  const waitResult = (record: ApprovalRecord | undefined): McpTextResult =>
    record ? jsonContent(isWithheldFor(record, mayReadByReach) ? withheld(record) : withCardMeta(record)) : jsonContent({ error: "approval_not_found" })
  // The last registration serves every connection; it uses only the engine, never this connection's caller.
  // The unregister function is dropped on purpose: the gateway registers once with its one engine for
  // the life of the process, and a later registration replaces this one by tool name.
  if (engine) registerWaitAdapter("approval_wait", createApprovalWaitAdapter(engine, waitResult))

  server.tool(
    "approval_request",
    "Raise an approval gate before an irreversible action (send/spend/publish/…). " +
      "Pins the exact `payload` (sha256, canonical JSON) behind a decision — " +
      "`approval_consume` later re-hashes and rejects any drift. Returns immediately " +
      "with status \"pending\"; poll `approval_get` or block on `approval_wait`. " +
      "Nothing you can call decides it. Without `target`, only a human decides, through a declared channel. " +
      "With a requestable `target` (today `action:pull-request:merge`, payload " +
      "`{repo: \"owner/name\", number, headSha}` with a 40-hex sha), the daemon validates the payload against the " +
      "target's schema, writes `kind`, `title` and `preview` itself (yours are ignored), ignores `reach: false`, " +
      "caps `expiresAt` at 2 hours, and reads who may decide from the operator's `tools.modes` pin on that target: " +
      "a human unless the pin names an agent (`approve` with approver `agent` or `any`), and then an agent holding " +
      "an `approval:decide` grant for the target, never yourself or your own operator. A missing, `auto` or `bypass` pin leaves it to a human. " +
      "With `supersedes`, the new request replaces a pending one: the old id is checked with the same right as `approval_cancel` before anything is created, then cancelled with `supersedeBy` set to the new id; the answer carries `superseded: \"<old id>\"`, or `supersedeFailed` if the old one stays open, and reusing the same old card cancels nothing (`supersedeSkipped: \"same_request\"`).",
    {
      target: z.string().min(1).optional().describe('A requestable target id, e.g. "action:pull-request:merge". Absent for a free request.'),
      kind: z.string().min(1).optional().describe('Free string naming the action class, e.g. "send", "spend", "publish". Required without `target`.'),
      title: z.string().min(1).optional().describe("One line, UI-ready: what a human is deciding. Required without `target`."),
      preview: jsonTolerant(z.unknown()).optional().describe(
        'JSON-ready preview for a UI to render (opaque to the engine). Preferred shape: { summary, sections: [{ title, text }] } ' +
          '(optional links and attachments). A free-form preview is accepted with a warning and rendered as readable text. Required without `target`.',
      ),
      payload: jsonTolerant(z.unknown()).optional().describe(
        "The exact payload the gated action will run with. Hashed (sha256, canonical JSON) and pinned — " +
          "`approval_consume` must pass byte-identical content back. Required, except with `exception` (the daemon kept the content): " +
          "a request without it is refused with `payload_required`, never opened with empty content. `null` is a payload.",
      ),
      taskId: z.string().optional().describe("Optional link to a task (informational in this lane)."),
      appId: z.string().optional().describe("Optional owning app id."),
      category: z.unknown().optional().describe("Refused: the daemon computes the category."),
      source: z.unknown().optional().describe("Refused: the daemon computes the origin."),
      operationId: z.unknown().optional().describe("Refused: the daemon creates it."),
      subjects: z.unknown().optional().describe("Refused: the daemon computes them."),
      voluntary: z.unknown().optional().describe("Refused: the daemon sets it."),
      policyRuleId: z.unknown().optional().describe("Refused: the daemon writes it."),
      policyRuleIds: z.unknown().optional().describe("Refused: the daemon writes them."),
      control: z.unknown().optional().describe("Refused: the daemon computes it."),
      reason: z.unknown().optional().describe("Refused: the daemon computes it. Give your reason in `reopenReason` or in the preview."),
      personal: z.boolean().optional().describe("true = only the owner in person may answer. You can ask for it, never waive it: false is refused. Refused (owner_unknown) unless the daemon is configured with exactly one declared human owner on an enabled approval channel that verifies who answers."),
      exception: z.object({ refusal: z.string().min(1) }).strict().optional().describe("The ready request a refusal gave you (`request.input`): ask for one exception to the rule that refused your call. Send nothing else with it, `wake` included: an exception always wakes the session that asked, because it is how a blocked agent gets going again. The responders the rule names answer; a yes lets your next identical call through once. Refused (`exception_closed`) when the rule admits none."),
      reopens: z.string().min(1).optional().describe("The id of a request that was refused. Only with `reopenReason`: a new reason, for this same content, sent to whoever said no."),
      reopenReason: z.string().min(1).optional().describe("The new reason for `reopens`."),
      supersedes: z.string().min(1).optional().describe("Id of a pending approval this request replaces. The old card is checked with the same right as `approval_cancel` before anything is created, then cancelled with `supersedeBy` set to the new id. Refused as `approval_not_pending`, `not_requester` or `approval_not_found` before creating anything; not with `exception` or `reopens`."),
      expiresAt: z.iso.datetime().optional().describe("Optional ISO timestamp after which a pending request auto-expires."),
      wake: z
        .boolean()
        .optional()
        .describe(
          "On by default: the daemon re-prompts YOUR session (or its proven continuation) when the request is decided, expires or is cancelled, instead of you polling. " +
            "Pass false to opt out. A caller with no proven session (or the shared claude-desktop identity) gets `wakeSet: false` and a reason.",
        ),
      consumableByAgent: z
        .boolean()
        .optional()
        .describe(
          "Compatibility for a session with no attested operator: when true, a LATER session carrying your same operator-assigned label may `approval_consume` this approval " +
            "if your own session is gone by then. A session with an attested operator does not need it: a session of the same operator already consumes. Never another agent. Refused when your session has no operator-assigned label.",
        ),
      reach: z
        .union([z.literal(false), z.object({ urgency: z.enum(["normal", "digest"]) }).strict()])
        .optional()
        .describe(
          'How the owner is told about it: false = the daemon does not announce it; { urgency: "digest" } = it may be ' +
            'grouped with others. Default: announced normally.',
        ),
    },
    async input => {
      if (!engine) return notAvailable
      // A model never chooses the type or the origin of a request.
      if (input.category !== undefined || input.source !== undefined) {
        return jsonContent({ error: "category and source are computed by the daemon; remove them from the request" })
      }
      try {
        refuseDaemonOnlyFields(input)
        if (input.supersedes !== undefined && (input.exception !== undefined || input.reopens !== undefined || input.reopenReason !== undefined)) {
          throw new ApprovalError("field_not_allowed", "`supersedes` cannot be combined with `exception` or `reopens`")
        }
        if (input.supersedes !== undefined) {
          if (refusedForApp(input.supersedes)) return jsonContent({ error: "app_isolated", message: "this app is served on its own address; open it there" })
          engine.assertCancelable(input.supersedes, requester())
        }
        if (input.exception !== undefined) {
          // The content, the rule and the responders come from the refusal the daemon kept, never from this call.
          // The refusal says everything: a field sent beside it would be dropped without a word.
          const extra = Object.entries(input).find(([key, value]) => key !== "exception" && value !== undefined)
          if (extra !== undefined) throw new ApprovalError("field_not_allowed", `send nothing else with \`exception\`: \`${extra[0]}\` is not read`)
          const gate = installedCallGate()
          if (gate === undefined) throw new ApprovalError("refusal_unknown", "no refusal is kept by this daemon")
          const open = gate.exception(input.exception.refusal, callerSessionId)
          const out = engine.openRequest({ kind: "exception", target: open.target, title: open.title, preview: open.preview, payload: open.payload, facts: open.facts, intake: open.intake }, requester())
          // An exception is how a blocked agent gets going again: it always wakes the session that asked.
          return jsonContent({ ...withCardMeta(out.record), ...(out.reused ? { reused: true } : {}), ...wakeReport(out.record, out.reused) })
        }
        // Optional in the published schema only because `exception` reads none: everywhere else the content is what is pinned.
        if (input.payload === undefined) {
          return jsonContent({ error: "payload_required", message: "`payload` is required: it is the exact content the decision pins (only a request with `exception` sends none)" })
        }
        const personal = personalFromCaller(input.personal)
        if ((input.reopens === undefined) !== (input.reopenReason === undefined)) {
          throw new ApprovalError("reopen_invalid", "reopens and reopenReason go together")
        }
        let { title, preview } = input
        let kind = input.kind
        let payload: unknown = input.payload
        let expiresAt = input.expiresAt
        let reach = input.reach
        let approver: ApprovalApprover | undefined
        let ruleResponders: ResponderStepRecord[] | undefined
        if (input.target !== undefined) {
          // One shared validation: known target, payload in schema, text built by the daemon.
          const described = describeRequestableTarget(input.target, input.payload)
          kind = described.kind
          title = described.title
          preview = described.preview
          payload = described.payload
          expiresAt = cappedExpiresAt(input.expiresAt, described.maxTtlMs)
          // `reach: false` would keep the delegate from ever being told.
          if (reach === false) reach = undefined
          approver = await (opts.approverOfTarget ?? approverFromConfig)(input.target)
          // With `approvals.rules`, the responders are the rule's for this agent and this target. A refusal of the target never closes the request: it stays open for the exception.
          const ruled = await installedCallGate()?.check({ site: "daemon", target: input.target, payload, look: true, ...(callerSessionId !== undefined ? { sessionId: callerSessionId } : {}) })
          if (ruled?.kind === "ask") ruleResponders = ruled.open.facts.responders
        } else if (kind === undefined || title === undefined || input.preview === undefined) {
          throw new Error("kind, title and preview are required without a target")
        }
        if (kind === CREATED_TOOL_APPROVAL_KIND) {
          // What the human reads for this class comes from the daemon, built
          // from the real payload and files. The agent's title/preview are
          // dropped: only `payload` is hashed, so they could say anything.
          if (!workspace) throw new Error(`${CREATED_TOOL_APPROVAL_KIND}: no workspace on this surface, refusing.`)
          ;({ title, preview } = await describeCreatedToolApproval(workspace, payload))
        }
        const create = () => engine.openRequest(
          {
            kind: kind!,
            ...(input.target !== undefined || kind === CREATED_TOOL_APPROVAL_KIND
              ? { target: input.target ?? nativeTarget(CREATED_TOOL_APPROVAL_KIND) }
              : {}),
            // The agent opened it on its own and the daemon does not hold the call: it commits to wait.
            // The daemon holds a created tool's call, so it is a control of the host and not the agent's own request.
            facts: {
              // Only a requestable target (checked above) and the created tool (built by the daemon) are vouched for: a free kind or appId is the model's.
              ...(input.target !== undefined || kind === CREATED_TOOL_APPROVAL_KIND ? { attested: true as const } : {}),
              source: { type: "host", id: "approval_request", verified: true },
              ...(kind === CREATED_TOOL_APPROVAL_KIND
                ? { category: "install" as const, control: "host" as const }
                : { control: "none" as const, reason: "agent-request" as const, voluntary: true }),
              ...(ruleResponders !== undefined ? { responders: ruleResponders } : {}),
            },
            ...(approver !== undefined ? { approver } : {}),
            title: title!,
            preview,
            payload,
            ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
            // On an attested path (a requestable target, the created tool) the daemon knows the origin: a model-chosen appId is ignored.
            ...(input.appId !== undefined && !(input.target !== undefined || kind === CREATED_TOOL_APPROVAL_KIND) ? { appId: input.appId } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            // The engine wakes the proven requesting session unless told not to (`resumption/open-wake.ts`).
            ...(input.wake === false ? { wake: false as const } : {}),
            ...(reach !== undefined ? { reach } : {}),
            ...(input.consumableByAgent ? { consumableByAgent: true } : {}),
            // One call, one request: a repeat finds the open request or the approval not yet consumed, and a no still binds the content.
            intake: {
              operationId: newOperationId(),
              reuse: true,
              enforceRefusal: true,
              ...(personal ? { personal } : {}),
              ...(input.reopens !== undefined && input.reopenReason !== undefined
                ? { reopens: { requestId: input.reopens, reason: input.reopenReason } }
                : {}),
            },
          },
          requester(),
        )
        const outcome: { record: ApprovalRecord; reused: boolean } & SupersedeOutcome =
          input.supersedes === undefined ? create() : await createSuperseding(engine, input.supersedes, requester(), create)
        const { record, reused, ...supersedeFields } = outcome
        const previewWarning =
          input.target === undefined && kind !== CREATED_TOOL_APPROVAL_KIND && !followsPreviewConvention(input.preview)
            ? PREVIEW_CONVENTION_WARNING
            : undefined
        return jsonContent({
          ...(isWithheldFor(record, mayReadByReach) ? withheld(record) : withCardMeta(record)),
          ...(reused ? { reused: true } : {}),
          ...(input.wake !== false ? wakeReport(record, reused) : {}),
          ...(previewWarning !== undefined ? { warning: previewWarning } : {}),
          ...supersedeFields,
        })
      } catch (err) {
        if (err instanceof ApprovalError) {
          return jsonContent({ error: err.message, code: err.code, ...err.detail })
        }
        return jsonContent({ error: err instanceof Error ? err.message : String(err) })
      }
    },
  )

  server.tool(
    "approval_get",
    "Read one approval's current state by id. Also returns the exact pinned `payload` (what a human is " +
      "approving) and its `contentSha256`, so you can re-read the text before sending. A payload over " +
      "64000 characters comes back as a cut string with `payloadTruncated: true`.",
    { id: z.string().min(1) },
    async input => {
      if (!engine) return notAvailable
      const record = engine.get(input.id)
      if (!record) return jsonContent({ error: "approval_not_found" })
      // The conversation that asked reading its answer back is how it acknowledges: only that conversation, and
      // only after this decision was delivered to it (a page, an operator or another session counts for nothing).
      // Read again afterwards: the answer shows the state this very call just recorded.
      if (record.status !== "pending") installedResumption()?.acknowledge(record.id, callerSessionId)
      const current = engine.get(input.id) ?? record
      return jsonContent(isWithheldFor(current, mayReadByReach) ? withheld(current) : withPayload(engine, current))
    },
  )

  server.tool(
    "approval_wait",
    "Block (bounded, 45s max) until this approval leaves pending — approved, denied, or " +
      "expired or cancelled — or the timeout elapses, whichever comes first. Returns the approval's " +
      "current state either way; check `status`, don't assume the wait means decided. " +
      "Past the detach threshold (10s by default) the call returns a detached result and the daemon " +
      "prompts you with the final state when the approval is approved, denied, expired or cancelled: " +
      "do not call it again in a loop. `timeoutMs` bounds only the blocking part, never the detached wait; " +
      "a `timeoutMs` below the threshold keeps the plain synchronous answer.",
    {
      id: z.string().min(1),
      timeoutMs: z.number().int().min(0).max(45_000).optional().describe("Default and hard ceiling: 45000. Bounds only the blocking part; a detached wait is not bounded by it."),
    },
    async (input, extra) => {
      if (!engine) return notAvailable
      const timeoutMs = Math.min(input.timeoutMs ?? 45_000, 45_000)
      // While this call blocks, its return is how the origin learns the answer: no wake message on top of it.
      const endBlocking = callerSessionId ? installedResumption()?.beginBlockingWait(input.id, callerSessionId) : undefined
      let record: ApprovalRecord | undefined
      try {
        record = await engine.wait(input.id, timeoutMs, extra?.signal)
      } finally {
        endBlocking?.()
      }
      if (callerSessionId && record && record.status !== "pending") installedResumption()?.waitReturned(input.id, callerSessionId, { interrupted: extra?.signal?.aborted === true && !isWaitRelease(extra.signal) })
      // Released at the detach threshold: a record that already left pending is a real
      // result and is returned; a still pending one has nothing to return.
      if (isWaitRelease(extra?.signal) && record?.status === "pending") throw extra.signal.reason
      return waitResult(record && record.status !== "pending" ? engine.get(input.id) ?? record : record)
    },
  )

  server.tool(
    "approval_consume",
    "Atomically mark an APPROVED approval consumed, iff `payload` hashes to the pinned " +
      "value and it was not consumed before, and you are the original requester, a session of the same attested operator (the agent identity the daemon proved at launch, for an approval that carries an `operationId`, as every new one does), or, for a session with no attested operator, a session with the same label when it was requested `consumableByAgent`. Call this " +
      "immediately before the irreversible action and do not perform it if this throws.",
    {
      id: z.string().min(1),
      payload: jsonTolerant(z.unknown()).describe("The exact payload — must match what `approval_request` pinned."),
    },
    async input => {
      if (!engine) return notAvailable
      try {
        if (refusedForApp(input.id)) return jsonContent({ error: "app_isolated", message: "this app is served on its own address; open it there" })
        const record = engine.consume(input.id, requester(), input.payload)
        return jsonContent(seenBy(record, mayReadByReach))
      } catch (err) {
        if (err instanceof ApprovalError) return jsonContent({ error: err.code, message: err.message })
        return jsonContent({ error: err instanceof Error ? err.message : String(err) })
      }
    },
  )

  server.tool(
    "approval_cancel",
    "Cancel a PENDING approval you requested, or one requested by a session carrying the same " +
      "attested operator as you (the agent identity the daemon proved at launch, for an approval that " +
      "carries an `operationId`, as every new one does), or one requested by an ended session whose " +
      "declared `succeededBy` chain leads to you, the approval names no operator and carries an " +
      "`operationId`, when your current agent identity matches the card and each middle link's " +
      "present current and frozen identities all match it with at least one present, usually because a " +
      "newer request replaces it (pass its id as `supersedeBy`). A cancelled approval can never be " +
      "decided or consumed, and the cards announced for it are closed. This is not a decision and " +
      "signs nothing; it only ever moves a request away from authorization.",
    {
      id: z.string().min(1),
      supersedeBy: z.string().min(1).optional().describe("Id of the replacement approval request, if any."),
    },
    async input => {
      if (!engine) return notAvailable
      try {
        if (refusedForApp(input.id)) return jsonContent({ error: "app_isolated", message: "this app is served on its own address; open it there" })
        const record = await engine.cancel(input.id, requester(), {
          ...(input.supersedeBy !== undefined ? { supersedeBy: input.supersedeBy } : {}),
        })
        return jsonContent(seenBy(record, mayReadByReach))
      } catch (err) {
        if (err instanceof ApprovalError) return jsonContent({ error: err.code, message: err.message })
        return jsonContent({ error: err instanceof Error ? err.message : String(err) })
      }
    },
  )
  if (opts.operatorOf) {
    registerRulesProposeTool(server, { ...(engine ? { engine } : {}), ...(callerSessionId ? { callerSessionId } : {}), operatorOf: opts.operatorOf, stateDir: () => opts.rulesStateDir ?? defaultApprovalsHomeDir() })
  }
  if (opts.delegate) {
    registerDelegatedDecideTool(server, { ...(engine ? { engine } : {}), ...(callerSessionId ? { callerSessionId } : {}), ...(opts.credentialSessionId ? { credentialSessionId: opts.credentialSessionId } : {}), callerOf: opts.delegate })
  }
}
