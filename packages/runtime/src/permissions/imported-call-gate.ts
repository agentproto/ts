/**
 * Per-call human approval on imported-MCP tool calls.
 *
 * An imported MCP tool (e.g. agentpush `send_message`) is reached through the
 * daemon's `McpProxyRegistry`, which has no per-call permission check and never
 * produces an ACP `session/request_permission`. This guard closes that gap for
 * the tools an operator names in `.agentproto/hooks.json`:
 *
 *   {"id":"hold-send","plane":"semantic","match":{"tool":"send_message"},"action":"hold"}
 *
 * A matching call is parked in the registry's pending-permissions inbox (the
 * same one `permissions_list` / `permissions_respond` and the
 * `session:permission-request` bus event serve) and only dispatched on
 * `allow_once`. A tool name is tested both bare (`send_message`) and
 * namespaced (`imported:<alias>/send_message`, the id form `app_tool_call`
 * already uses) so a rule can be scoped to one import.
 *
 * The fallback decision is `"allow"`: with no hooks.json, a log-only file, or
 * no matching rule, nothing is held and the call is dispatched untouched.
 * Any non-allow action (`hold`, `deny`, `gate`) routes to the human hold: this
 * seam has no shell-gate runner and does not auto-deny real work.
 *
 * Node scope (AIP-34): the guard derives the CALLER's scope itself and hands
 * it to the proxy as per-call headers (`x-agentproto-caller-session`, and
 * `x-agentproto-caller-node` when the session's ground lies in a declared
 * node), which the proxy sends to http/sse servers on this machine or ones
 * that opted in. A call that names a session the daemon does not know is
 * refused before anything is dispatched, hooks or not; a call that names no
 * session is a host call and is dispatched with no headers.
 *
 * `action:"approve"`: the call is held behind a pinned approval (the approvals
 * engine) instead of a plain allow/reject prompt. The request kind is
 * `imported-tool:<alias>/<tool>` and its payload is `{alias, toolName, args}`.
 * The guard never decides for the human: it waits for a decision, consumes the
 * approval against the payload recomputed from the arguments about to be sent,
 * and only then allows the call. A refusal, an expiry, a timeout, an engine
 * error, or a consume that fails (already used, different arguments, wrong
 * requester) refuses the call and nothing is sent. Without an engine, an
 * `approve` rule refuses the call.
 *
 * Deny grants (T3b): a caller whose descriptor carries `toolDenyGrants` (from
 * its AGENT manifest's `tools` deny items) is refused a `<alias>/<tool>` they
 * name, with a reason naming the tool and the grant, before hooks or the
 * human hold. Deny-only: no grants, no evaluation.
 */

import type { ActionGate } from "./action-gate.js"
import type { ApprovalsEngine } from "../approvals/engine.js"
import { requestHumanApproval } from "../approvals/human-approval.js"
import { ApprovalError, type ApprovalRequester } from "../approvals/types.js"
import { callerHeaders, callerScopes, type CallerScopes } from "./caller-scope.js"
import { decideRule, loadHooksConfig, type HookRule } from "../config/hooks-config.js"
import type { ProxyCallGuard } from "../mcp/proxy.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { createSubsessionMinter } from "../subsession-minter.js"
import { toolDenyRefusal } from "../tools/tool-deny-gate.js"
import { importedTarget } from "./target-id.js"

export interface ImportedCallGuardOptions {
  registry: Pick<SessionsRegistry, "requestToolPermission" | "get">
  /** Workspace whose hooks.json applies when the caller session is unknown. */
  workspace: string
  /** Fail-closed ceiling on waiting for a human. Default 10 minutes. */
  timeoutMs?: number
  /** Where trees are read from. Default: the daemon's shared instance. */
  scopes?: CallerScopes
  /** AIP-59 section 8: an import that speaks it gets a minted sub-session
   *  token instead of the spoofable caller header. Unset = today's behaviour. */
  subsessions?: ReturnType<typeof createSubsessionMinter>
  /** Approvals engine serving `action:"approve"` rules. Unset: such a rule
   *  refuses the call. */
  approvals?: Pick<ApprovalsEngine, "request" | "wait" | "consume">
  /** Action decision (`action-gate.ts`). Unset: no action decision. */
  actionGate?: ActionGate
  /** The tool's cached MCP `readOnlyHint` (unknown before the import's tool list is cached). */
  readOnlyHint?: (alias: string, toolName: string) => boolean | undefined
}

/** Default lifetime of an approval request and ceiling on waiting for it. */
const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000
const PREVIEW_MAX_STRING = 500
const PREVIEW_MAX_DEPTH = 6
const SENSITIVE_KEY = /secret|token|passw|authorization|api[-_]?key|credential|cookie|private[-_]?key|signature|bearer/i

/** JSON-safe copy of `value` for a human-facing preview: values under
 *  sensitive-looking keys are masked, long strings cut, depth bounded. */
function previewValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value
  if (typeof value === "string") {
    return value.length > PREVIEW_MAX_STRING ? `${value.slice(0, PREVIEW_MAX_STRING)}... (${value.length} chars)` : value
  }
  if (value === undefined) return null
  if (typeof value !== "object") return String(value)
  if (depth >= PREVIEW_MAX_DEPTH) return "[nested]"
  if (Array.isArray(value)) return value.slice(0, 50).map(v => previewValue(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) ? "[redacted]" : previewValue(v, depth + 1)
  }
  return out
}

type ApproveOutcome = { allow: true } | { allow: false; reason: string }

async function requireApproval(
  engine: NonNullable<ImportedCallGuardOptions["approvals"]>,
  rule: HookRule,
  call: { alias: string; toolName: string; args: unknown },
  requester: ApprovalRequester,
  totalTimeoutMs: number | undefined,
): Promise<ApproveOutcome> {
  const { alias, toolName, args } = call
  const label = `${toolName} on ${alias}`
  // The request never outlives the guard's own wait: when the guard gives up,
  // the approval is already expired and cannot be decided afterwards.
  const ttlMs = Math.min(rule.approve?.expiresInMs ?? DEFAULT_APPROVAL_TTL_MS, totalTimeoutMs ?? Infinity)
  const deadline = Date.now() + ttlMs + 1_000
  try {
    // The wait loop is the shared one (`approvals/human-approval.ts`): this
    // site words its own exits and consumes the approval on its own terms.
    const outcome = await requestHumanApproval(engine, {
      kind: `imported-tool:${alias}/${toolName}`,
      target: importedTarget(alias, toolName),
      title: `Approve ${label}`,
      preview: { alias, toolName, args: previewValue(args) },
      payload: { alias, toolName, args },
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    }, requester, { deadline })
    if (outcome.outcome === "expired") {
      return { allow: false, reason: `${label} timed out waiting for approval; nothing was sent.` }
    }
    if (outcome.outcome === "disappeared") {
      return { allow: false, reason: `${label}: the approval request disappeared; nothing was sent.` }
    }
    if (outcome.outcome === "cancelled") {
      // Unreachable today: this site passes no signal. A cancelled wait
      // refuses the call like any other non-decision.
      return { allow: false, reason: `${label} was cancelled before a decision; nothing was sent.` }
    }
    // Decided: the terminal status words the refusal, approved falls through.
    if (outcome.status !== "approved") {
      const reason = outcome.status === "denied"
        ? `${label} was rejected by the operator; nothing was sent.`
        : outcome.status === "expired"
          ? `${label}: the approval expired before a decision; nothing was sent.`
          : `${label}: the approval is "${outcome.status}", not approved; nothing was sent.`
      return { allow: false, reason }
    }
    // Recomputed now from the arguments about to be forwarded: a change since
    // the request, or a reused approval, makes this throw.
    engine.consume(outcome.id, requester, { alias, toolName, args })
    return { allow: true }
  } catch (err) {
    const detail = err instanceof ApprovalError ? err.code : err instanceof Error ? err.message : String(err)
    return { allow: false, reason: `${label}: approval could not be used (${detail}); nothing was sent.` }
  }
}

export function createImportedCallGuard(opts: ImportedCallGuardOptions): ProxyCallGuard {
  return async ({ alias, toolName, args, context }) => {
    const callerSessionId = context?.callerSessionId
    const callerScope = (opts.scopes ?? callerScopes).resolve(callerSessionId, opts.registry)
    if (callerScope.kind === "refused") return { allow: false, reason: callerScope.reason }
    const caller = callerSessionId ? opts.registry.get(callerSessionId) : undefined
    const refusal = toolDenyRefusal(caller?.toolDenyGrants, `${alias}/${toolName}`, callerSessionId)
    const action = opts.actionGate?.decide({
      site: "imported",
      tool: `${alias}/${toolName}`,
      callerSessionId,
      grantRefusal: refusal?.reason,
      readOnlyHint: opts.readOnlyHint?.(alias, toolName),
    })
    if (refusal) return { allow: false, reason: `${refusal.reason}; nothing was sent.` }
    if (action?.verdict === "deny") return { allow: false, reason: `${action.reason}; nothing was sent.` }

    let headers = callerHeaders(callerScope)
    let aip59 = false
    if (opts.subsessions && callerScope.kind === "session") {
      // Whether the import speaks AIP-59 is a config lookup: a failure there
      // (unreadable imports file) means "no", so it never blocks other imports.
      aip59 = await opts.subsessions.applies(alias).catch(() => false)
    }
    if (aip59 && opts.subsessions && callerScope.kind === "session") {
      try {
        // The token is the ONLY identity an AIP-59 server receives: no bare
        // caller-session claim, no node id (the server may be remote).
        const token = await opts.subsessions.tokenFor(alias, callerScope.sessionId)
        headers = { "agentproto-subsession": token }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return {
          allow: false,
          reason: `${alias}: could not mint a sub-session token (${message}); nothing was sent.`,
        }
      }
    }
    const proceed = { allow: true as const, ...(headers ? { headers } : {}) }
    const rules = loadHooksConfig(caller?.cwd ?? opts.workspace)
    if (rules.length === 0) return proceed

    const matched = [toolName, `imported:${alias}/${toolName}`]
      .map(name => decideRule(rules, { tool: name }, "allow"))
      .filter(d => d.decision !== "allow")
    if (matched.length === 0) return proceed

    // A pinned approval wins over any other matching non-allow rule: at this
    // seam hold, deny and gate all degrade to the same plain human prompt, and
    // the pinned, single-use approval is strictly stronger than that prompt.
    const approveRule = matched.find(d => d.decision === "approve")?.rule
    if (approveRule) {
      if (!opts.approvals) {
        return {
          allow: false,
          reason: `${toolName} on ${alias} requires an approval (rule "${approveRule.id}") but this daemon has no approvals engine; nothing was sent.`,
        }
      }
      const requester: ApprovalRequester = callerSessionId ? { sessionId: callerSessionId } : { operator: true }
      const approved = await requireApproval(opts.approvals, approveRule, { alias, toolName, args }, requester, opts.timeoutMs)
      return approved.allow ? proceed : approved
    }

    const outcome = await opts.registry.requestToolPermission({
      ...(callerSessionId ? { sessionId: callerSessionId } : {}),
      toolName,
      text: `Allow "${toolName}" on ${alias}?`,
      rawInput: { alias, toolName, args },
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    })
    if (outcome.decision === "approve") return proceed
    if (outcome.decision === "deny") {
      return { allow: false, reason: `${toolName} on ${alias} was rejected by the operator; nothing was sent.` }
    }
    return {
      allow: false,
      reason:
        outcome.reason === "timeout"
          ? `${toolName} on ${alias} timed out waiting for operator approval; nothing was sent.`
          : `${toolName} on ${alias} was cancelled (${outcome.reason}) before approval; nothing was sent.`,
    }
  }
}
