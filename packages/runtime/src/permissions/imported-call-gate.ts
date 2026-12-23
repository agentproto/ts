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
 * Every non-allow hooks rule (`hold`, `gate`, `deny` and `approve`) routes
 *  through the same pinned approval from the approvals engine: the request kind
 *  is `imported-tool:<alias>/<tool>` and its payload is `{alias, toolName,
 *  args}`. This seam no longer opens a plain pending permission: no rule here
 *  reaches `registry.requestToolPermission`. A `deny` hooks rule stays a human
 *  decision (a request), never a silent refusal: the only hard refusals at
 *  this seam are the deny grants (`tool-deny-gate.ts`) and the action gate's
 *  `deny` verdict. The guard never decides for the human: it waits for a
 *  decision, consumes the approval against the payload recomputed from the
 *  arguments about to be sent, and only then allows the call. A refusal, an
 *  expiry, a timeout, an engine error, or a consume that fails (already used,
 *  different arguments, wrong requester) refuses the call and nothing is sent.
 *  Without an engine, a matching rule refuses the call.
 *
 * `tools.modes` pin (the daemon config's per-target table): a line on the
 *  imported target `<alias>/<tool>` wins over the hooks rule, exactly as it
 *  does for an app tool. `auto` runs the call with nothing opened, `approve`
 *  asks through the engine (the line's `approver` rides on the request, so
 *  REACH can route it), `bypass` runs the call without a prompt and without a
 *  verdict (journalled on the action gate; an explicit `deny` verdict from
 *  it still applies). `bypass` binds to the daemon's owner only: a session
 *  caller never receives it.
 *
 * The action gate's `ask` verdict (a classified effectful call, or the gate
 *  in `enforce`) forces a human decision in every mode but `bypass`, even
 *  when no hooks rule matches.
 *
 * Deny grants (T3b): a caller whose descriptor carries `toolDenyGrants` (from
 * its AGENT manifest's `tools` deny items) is refused a `<alias>/<tool>` they
 * name, with a reason naming the tool and the grant, before hooks or the
 * human hold. Deny-only: no grants, no evaluation.
 */

import type { ActionGate } from "./action-gate.js"
import type { ApprovalsEngine } from "../approvals/engine.js"
import { requestHumanApproval } from "../approvals/human-approval.js"
import { maskedPreview } from "../approvals/masked-preview.js"
import { buildRefusal, factsOf, installedCallGate, intakeOf, logPass, type CallGate, type GateDecision } from "../approvals/call-gate/index.js"
import { ApprovalError, type ApprovalRequester } from "../approvals/types.js"
import { callerHeaders, callerScopes, type CallerScopes } from "./caller-scope.js"
import { decideRule, loadHooksConfig } from "../config/hooks-config.js"
import { loadConfig } from "../config/config.js"
import type { ProxyCallGuard } from "../mcp/proxy.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { createSubsessionMinter } from "../subsession-minter.js"
import { resolveMode, toolModesFromConfig, type StoredToolModeSetting, type ToolApprover } from "../tool-mode/index.js"
import { toolDenyRefusal } from "../tools/tool-deny-gate.js"
import { importedTarget } from "./target-id.js"

/** The daemon builds its call gate where it builds the first guard that reads it. */
export { installDaemonCallGate } from "../approvals/call-gate/daemon.js"

export interface ImportedCallGuardOptions {
  registry: Pick<SessionsRegistry, "get">
  /** Workspace whose hooks.json applies when the caller session is unknown. */
  workspace: string
  /** Fail-closed ceiling on waiting for a human. Default 10 minutes. */
  timeoutMs?: number
  /** Where trees are read from. Default: the daemon's shared instance. */
  scopes?: CallerScopes
  /** AIP-59 section 8: an import that speaks it gets a minted sub-session
   *  token instead of the spoofable caller header. Unset = today's behaviour. */
  subsessions?: ReturnType<typeof createSubsessionMinter>
  /** Approvals engine serving every non-allow hooks rule and the `ask`
   *  verdict. Unset: a matching rule (or an `ask` verdict) refuses the call. */
  approvals?: Pick<ApprovalsEngine, "request" | "wait" | "consume">
  /** Action decision (`action-gate.ts`). Unset: no action decision. */
  actionGate?: ActionGate
  /** The tool's cached MCP `readOnlyHint` (unknown before the import's tool list is cached). */
  readOnlyHint?: (alias: string, toolName: string) => boolean | undefined
  /** The `tools.modes` record backing the per-target mode table. Unset: read
   *  from the daemon config. Tests inject a record directly. */
  toolModes?: Readonly<Record<string, StoredToolModeSetting>>
  /** The one resolution of the rules. Unset: the daemon's installed gate, and without one the path of old. */
  callGate?: CallGate
  /** Where the one line of a call a rule let through goes. Default: the console. */
  log?: (line: string) => void
}

/** The config-backed `tools.modes` record, the same one `tool_modes_set` writes. */
async function configuredToolModes(): Promise<Record<string, StoredToolModeSetting> | undefined> {
  const cfg = await loadConfig().catch(() => undefined)
  return cfg === undefined ? undefined : toolModesFromConfig(cfg)
}

/** Default lifetime of an approval request and ceiling on waiting for it. */
const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000

type ApproveOutcome = { allow: true } | { allow: false; reason: string }

async function requireApproval(
  engine: NonNullable<ImportedCallGuardOptions["approvals"]>,
  call: { alias: string; toolName: string; args: unknown },
  requester: ApprovalRequester,
  opts: { totalTimeoutMs: number | undefined; ttlMs: number; approver?: ToolApprover; gated?: GateDecision },
): Promise<ApproveOutcome> {
  const { alias, toolName, args } = call
  const label = `${toolName} on ${alias}`
  // The request never outlives the guard's own wait: when the guard gives up,
  // the approval is already expired and cannot be decided afterwards.
  const ttlMs = Math.min(opts.ttlMs, opts.totalTimeoutMs ?? Infinity)
  const deadline = Date.now() + ttlMs + 1_000
  try {
    // The wait loop is the shared one (`approvals/human-approval.ts`): this
    // site words its own exits and consumes the approval on its own terms.
    const outcome = await requestHumanApproval(engine, {
      kind: `imported-tool:${alias}/${toolName}`,
      target: importedTarget(alias, toolName),
      facts: { attested: true, source: { type: "imported", id: alias, verified: true }, control: "host", ...factsOf(opts.gated) },
      ...(intakeOf(opts.gated) ? { intake: intakeOf(opts.gated)! } : {}),
      ...(opts.approver !== undefined ? { approver: opts.approver } : {}),
      title: `Approve ${label}`,
      card: { tool: { name: toolName }, args },
      preview: { alias, toolName, args: maskedPreview(args) },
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
    // A refused content says which request refused it and how to reopen it: the agent needs that sentence.
    if (err instanceof ApprovalError && err.code === "refused_content") return { allow: false, reason: `${label}: ${err.message}; nothing was sent.` }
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
    const target = importedTarget(alias, toolName)
    // The per-target mode table (`tools.modes`) is consulted before the hooks
    // rules, and a line on the imported target wins over them, exactly as it
    // does for an app tool.
    const settings = opts.toolModes ?? (await configuredToolModes())
    const resolved = resolveMode(settings, target, callerSessionId ?? "owner")
    // The hooks rules only speak when the table has not already answered `auto`, `bypass` or `approve`.
    const hookRules = resolved?.mode === undefined ? loadHooksConfig(caller?.cwd ?? opts.workspace) : []
    const hooks = [toolName, `imported:${alias}/${toolName}`]
      .map(name => decideRule(hookRules, { tool: name }, "allow"))
      .filter(d => d.decision !== "allow")
    // A `deny` of hooks.json refuses. It is no longer a card for a human: the owner can still admit an exception.
    const hookDeny = hooks.find(d => d.decision === "deny")?.rule
    const gate = opts.callGate ?? installedCallGate()
    const gated = await gate?.check({
      site: "imported", target, payload: { alias, toolName, args },
      // The host built this site: an imported call is a tool, whatever the server calls it.
      category: "tool", categoryVerified: true,
      ...(callerSessionId !== undefined ? { sessionId: callerSessionId } : {}),
      ...(hookDeny !== undefined ? { hookDeny: { rule: hookDeny.id } } : {}),
      ...(refusal ? { explicitDenial: { source: "aip38" as const, detail: refusal.reason } }
        : action?.verdict === "deny" ? { explicitDenial: { source: "action-gate" as const, ...(action.reason ? { detail: action.reason } : {}) } } : {}),
    })
    if (gated?.kind === "refuse") return { allow: false, reason: gated.refusal.message }
    if (gate === undefined && hookDeny !== undefined && !refusal && action?.verdict !== "deny") {
      return { allow: false, reason: buildRefusal({ code: "hook_denied", target, rule: `hooks.json:${hookDeny.id}`, final: false, exception: [{ who: "owner" }] }).message }
    }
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
    // Who the approval request is for: the calling session, or the operator
    // for a host call.
    const requester: ApprovalRequester = callerSessionId ? { sessionId: callerSessionId } : { operator: true }
    const noEngine = (why: string): { allow: false; reason: string } => ({
      allow: false,
      reason: `${toolName} on ${alias} ${why} but this daemon has no approvals engine; nothing was sent.`,
    })

    // An approval the agent already holds for this very call (a voluntary request, an exception): used once.
    if (gated?.kind === "approved") {
      if (!opts.approvals) return noEngine("holds an approval")
      try {
        opts.approvals.consume(gated.id, requester, { alias, toolName, args })
        return proceed
      } catch (err) {
        return { allow: false, reason: `${toolName} on ${alias}: the approval could not be used (${err instanceof Error ? err.message : String(err)}); nothing was sent.` }
      }
    }
    const ruled = gated?.kind === "pass" || gated?.kind === "ask"
    if (gated?.kind === "pass") logPass(opts.log, target, gated)
    if (!ruled && resolved?.mode === "bypass") {
      // No verdict consulted, no prompt: the journal line is the audit trail.
      opts.actionGate?.bypassed?.({ site: "imported", tool: target, callerSessionId })
      return proceed
    }
    const auto = resolved?.mode === "auto"
    if (!ruled && auto && action?.verdict !== "ask") {
      // The table's own answer: the call runs with nothing opened, whatever
      // the hooks rules on it would otherwise ask. Only the action gate's
      // `ask` verdict still reaches the engine under `auto`.
      return proceed
    }

    let ttlMs = DEFAULT_APPROVAL_TTL_MS
    let approver: ToolApprover | undefined
    let why: string | undefined
    const rule = hooks[0]?.rule
    if (gated?.kind === "ask") {
      // A rule asks, and names who answers; the hooks rules on the same call join the same request.
      ttlMs = rule?.approve?.expiresInMs ?? DEFAULT_APPROVAL_TTL_MS
      why = `requires an approval (rule "${gated.open.facts.policyRuleId ?? "approvals.rules"}")`
    } else if (!ruled && resolved?.mode === "approve") {
      // The table asked: the hooks rules on the same call are overridden.
      approver = resolved.approver
      why = `is pinned to "approve" on ${target}`
    } else if (hooks.length > 0) {
      // Every non-allow, non-deny rule (`hold`, `gate`, `approve`) opens the same engine approval. The first matching rule names the request.
      ttlMs = rule?.approve?.expiresInMs ?? DEFAULT_APPROVAL_TTL_MS
      why = `requires an approval (rule "${rule?.id}")`
    } else if (action?.verdict === "ask") {
      // The action gate asked for a decision on a classified effectful
      // call (or the gate runs in `enforce`): the hooks rules stay silent.
      why = `was classified as needing a decision by the action gate (${action.reason ?? "no reason given"})`
    } else {
      return proceed
    }
    if (!opts.approvals) return noEngine(why ?? "requires an approval")
    const approved = await requireApproval(opts.approvals, { alias, toolName, args }, requester, {
      totalTimeoutMs: opts.timeoutMs,
      ttlMs,
      ...(approver !== undefined ? { approver } : {}),
      ...(gated !== undefined ? { gated } : {}),
    })
    return approved.allow ? proceed : approved
  }
}
