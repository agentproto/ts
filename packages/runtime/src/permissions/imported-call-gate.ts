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
 * Order of the decision, first to last: (1) an explicit refusal is final and
 *  answers first: an AIP-38 deny grant, or the action gate's `deny` verdict;
 *  no rule and no exception lifts it, with or without an `approvals.rules`
 *  block. (2) A `deny` of hooks.json refuses the call (the owner can still
 *  admit an exception through `approval_request`); it is no longer a card.
 *  (3) The call gate (`approvals/call-gate/`) applies the written
 *  `approvals.rules`: `allow` lets the call through, `notify` too after writing a notice, `ask` opens one request
 *  for the rule's responders, `deny` refuses with a stable code. (4) The
 *  remaining hooks rules and the `tools.modes` pin below.
 *
 * Without an `approvals.rules` block the gate changes nothing: with no
 *  hooks.json, a log-only file, or no matching rule the call is dispatched
 *  untouched. With a block, a tool that no rule names and no written `"*"`
 *  covers asks the owner (AIP-7, step 5). Every other non-allow hooks action
 *  (`hold`, `gate`, `approve`) opens the same pinned approval from the
 *  approvals engine: the request kind is `imported-tool:<alias>/<tool>` and
 *  its payload is `{alias, toolName, args}`. This seam never opens a plain
 *  pending permission. The guard never decides for the human: it waits for a
 *  decision, consumes the approval against the payload recomputed from the
 *  arguments about to be sent, and only then allows the call. A refusal, an
 *  expiry, a timeout, an engine error, or a consume that fails (already used,
 *  different arguments, wrong requester) refuses the call and nothing is sent.
 *  Without an engine, a matching rule refuses the call.
 *
 * `tools.modes` pin (the daemon config's per-target table): a line on the
 *  imported target `<alias>/<tool>` wins over a `hold`/`gate`/`approve` hooks
 *  rule, exactly as it does for an app tool, but never over a refusal above.
 *  `auto` runs the call with nothing opened, `approve`
 *  asks through the engine (the line's `approver` rides on the request, so
 *  REACH can route it), `bypass` runs the call without a prompt and without a
 *  verdict (journalled on the action gate). `bypass` binds to the daemon's
 *  owner only: a session caller never receives it.
 *
 * The action gate's `ask` verdict (a classified effectful call, or the gate
 *  in `enforce`) forces a human decision in every mode but `bypass`, even
 *  when no hooks rule matches.
 *
 * Deny grants (T3b): a caller whose descriptor carries `toolDenyGrants` (from
 * its AGENT manifest's `tools` deny items) is refused a `<alias>/<tool>` they
 * name, or a name an installed app exposes that tool under (`<prefix>_<name>`,
 * read at each call), with a reason naming the tool and the grant, before hooks,
 * rules or the human hold. Deny-only: no grants, no evaluation.
 */

import type { ActionGate } from "./action-gate.js"
import type { ApprovalsEngine } from "../approvals/engine.js"
import { requestHumanApproval } from "../approvals/human-approval.js"
import { maskedPreview } from "../approvals/masked-preview.js"
import { buildRefusal, factsOf, installedCallGate, intakeOf, logPass, type CallGate, type GateDecision } from "../approvals/call-gate/index.js"
import { serverIdentityIn } from "../approvals/rules/conditions.js"
import { ApprovalError, type ApprovalRequester } from "../approvals/types.js"
import { callerHeaders, callerScopes, type CallerScopes } from "./caller-scope.js"
import { decideRule, loadHooksConfig } from "../config/hooks-config.js"
import { loadConfig } from "../config/config.js"
import type { ProxyCallGuard } from "../mcp/proxy.js"
import { currentRunLaunchers } from "../orchestration/run-launchers-context.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { createSubsessionMinter } from "../subsession-minter.js"
import { resolveMode, toolModesFromConfig, type StoredToolModeSetting, type ToolApprover } from "../tool-mode/index.js"
import { toolDenyRefusal } from "../tools/tool-deny-gate.js"
import { grantsJudgedFor, launchersNow } from "../sessions/launcher-grants.js"
import { grantsForCall, inheritedFor, readInheritedNow } from "../tools/inherit-deny.js"
import { importedTarget } from "./target-id.js"
import { canonicalPayloadFor, sha256Hex } from "../approvals/canonical.js"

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
  /** The MCP names the installed apps expose an imported tool under (`<prefix>_<name>`), read at each call: a refusal written on one is read as one written on `<alias>/<tool>`. */
  exposedNames?: (alias: string, toolName: string) => readonly string[]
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

/** What the guard is asked: a call, and, for a step of a run, the session behind the run it is being judged for. */
type JudgedCall = Parameters<ProxyCallGuard>[0] & { forLauncher?: string; unidentified?: string }

/** The names a refusal may be written on for an imported tool: `<alias>/<tool>` first, then the names installed apps expose it under. */
function namesOf(exposed: ImportedCallGuardOptions["exposedNames"], alias: string, toolName: string, calledAs?: string): string[] {
  return [`${alias}/${toolName}`, ...(calledAs !== undefined ? [`${calledAs}/${toolName}`] : []), ...(exposed?.(alias, toolName) ?? [])]
}

/**
 * A call that comes from a step of a workflow run has no caller of its own. It is judged for each session behind the run as that
 * session calling it: the explicit refusals of all of them first (the copy taken at launch and what they are refused now), then
 * the rules and approvals once per session still there, and once for the sessions that are gone (an unidentified caller). The
 * call itself goes out as it always did, with no session identity: only the judging is done for them.
 */
function forRunLaunchers(inner: (call: JudgedCall) => ReturnType<ProxyCallGuard>, registry: Pick<SessionsRegistry, "get">, exposedNames?: ImportedCallGuardOptions["exposedNames"]): ProxyCallGuard {
  return async call => {
    const launchers = call.context?.callerSessionId === undefined ? currentRunLaunchers() : undefined
    if (launchers === undefined || launchers.length === 0) return inner(call)
    // The launchers as they are now and the setting (what a launcher inherited applies only when it is `on`), each read once for the call.
    const now = await launchersNow(launchers, registry)
    // The names an app exposes the tool under only matter to a launcher that is refused something (its own or inherited).
    const refused = now.launchers.some(l => (l.denyGrants?.length ?? 0) > 0 || (l.inheritedDenyGrants?.length ?? 0) > 0)
    const names = namesOf(refused ? exposedNames : undefined, call.alias, call.toolName, call.calledAs)
    for (const l of now.launchers) {
      const refusal = names.map(n => toolDenyRefusal(grantsJudgedFor(l, n, now.mode), n, l.sessionId)).find(r => r !== undefined)
      if (refusal) return { allow: false, reason: `${refusal.reason}; nothing was sent.` }
    }
    const live = launchers.filter(l => registry.get(l.sessionId) !== undefined)
    for (const l of live) {
      const answer = await inner({ ...call, forLauncher: l.sessionId })
      if (!answer.allow) return answer
    }
    // Sessions that are gone are judged once, as an unidentified caller, which is also how the call is made; when none is gone and
    // every session was asked, the call is not asked again in the name of nobody.
    return live.length === launchers.length ? { allow: true } : inner({ ...call, unidentified: launchers.find(l => registry.get(l.sessionId) === undefined)!.sessionId })
  }
}

export function createImportedCallGuard(opts: ImportedCallGuardOptions): ProxyCallGuard {
  return forRunLaunchers(importedCallGuard(opts), opts.registry, opts.exposedNames)
}

function importedCallGuard(opts: ImportedCallGuardOptions): (call: JudgedCall) => ReturnType<ProxyCallGuard> {
  return async ({ alias, calledAs, toolName, args, context, forLauncher, unidentified: unidentifiedIn, serverIdentity }) => {
    // The owner opening makes the call: judged for `owner-opening:<account>`, and what would ask a human is refused, never asked.
    const ownerOpening = context?.ownerOpening
    const unidentified = unidentifiedIn ?? ownerOpening
    const cannotAsk = (why: string): { allow: false; reason: string } => ({ allow: false, reason: `${toolName} on ${alias} ${why}, which this call cannot ask; nothing was sent.` })
    // The scope, and so the headers, are those of the call as it is made: a session it is only judged for adds no identity.
    const callerScope = (opts.scopes ?? callerScopes).resolve(context?.callerSessionId, opts.registry)
    if (callerScope.kind === "refused") return { allow: false, reason: callerScope.reason }
    const callerSessionId = context?.callerSessionId ?? forLauncher
    const caller = callerSessionId ? opts.registry.get(callerSessionId) : undefined
    // `<alias>/<tool>` and every exposed name an installed app gives the tool: a refusal written on either is read.
    // What the caller inherits and the setting are read once for the call, not once per name.
    const inherited = await readInheritedNow(callerSessionId !== undefined ? inheritedFor(opts.registry, callerSessionId) : undefined)
    // The exposed names are read only when the caller is refused something, its own or inherited.
    const own = caller?.toolDenyGrants ?? []
    const carries = own.length > 0 || inherited !== undefined
    const refusal = namesOf(carries ? opts.exposedNames : undefined, alias, toolName, calledAs).map(n => toolDenyRefusal(grantsForCall({ own, inherited, tool: n, sessionId: callerSessionId }), n, callerSessionId)).find(r => r !== undefined)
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
    // A line written on the import id counts too; between the two, one that asks wins.
    const principal = callerSessionId ?? (unidentified !== undefined ? "unidentified" : "owner")
    const lines = [target, ...(calledAs !== undefined ? [importedTarget(calledAs, toolName)] : [])].map(t => resolveMode(settings, t, principal))
    const resolved = lines.find(line => line?.mode === "approve") ?? lines.find(line => line !== undefined)
    // The hooks rules only speak when the table has not already answered `auto`, `bypass` or `approve`.
    const hookRules = resolved?.mode === undefined ? loadHooksConfig(caller?.cwd ?? opts.workspace) : []
    const hooks = [toolName, ...[alias, ...(calledAs !== undefined ? [calledAs] : [])].map(name => `imported:${name}/${toolName}`)]
      .map(name => decideRule(hookRules, { tool: name }, "allow"))
      .filter(d => d.decision !== "allow")
    // A `deny` of hooks.json refuses. It is no longer a card for a human: the owner can still admit an exception.
    const hookDeny = hooks.find(d => d.decision === "deny")?.rule
    // An explicit refusal (AIP-38 grant, action-gate `deny`) is final and answers first, before a `deny` of hooks.json and before any rule: nothing lifts it.
    if (refusal) return { allow: false, reason: `${refusal.reason}; nothing was sent.` }
    if (action?.verdict === "deny") return { allow: false, reason: `${action.reason}; nothing was sent.` }
    const gate = opts.callGate ?? installedCallGate()
    const gated = await gate?.check({
      site: "imported", target, payload: { alias, toolName, args },
      // The host built this site: an imported call is a tool, whatever the server calls it.
      category: "tool", categoryVerified: true,
      // The fact the host computed for the connection this call would reach: a rule may read it, nothing else fills it.
      ...(serverIdentity !== undefined ? { facts: { "server.identity": serverIdentity } } : {}),
      ...(callerSessionId !== undefined ? { sessionId: callerSessionId } : unidentified !== undefined ? { unidentified } : {}),
      ...(hookDeny !== undefined ? { hookDeny: { rule: hookDeny.id } } : {}),
    })
    if (gated?.kind === "refuse") return { allow: false, reason: gated.refusal.message }
    if (gate === undefined && hookDeny !== undefined) {
      return { allow: false, reason: buildRefusal({ code: "hook_denied", target, rule: `hooks.json:${hookDeny.id}`, final: false, exception: [{ who: "owner" }] }).message }
    }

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
    // The identity the decision rests on, when it read one: the connection it is sent on has to be that one.
    const decidedIdentity = serverIdentityIn(gated?.facts)
    const proceed = { allow: true as const, ...(headers ? { headers } : {}), ...(decidedIdentity !== undefined ? { identity: decidedIdentity } : {}) }
    // Who the approval request is for: the calling session, or the operator
    // for a host call.
    const requester: ApprovalRequester = callerSessionId ? { sessionId: callerSessionId } : unidentified !== undefined ? { sessionId: unidentified } : { operator: true }
    const noEngine = (why: string): { allow: false; reason: string } => ({
      allow: false,
      reason: `${toolName} on ${alias} ${why} but this daemon has no approvals engine; nothing was sent.`,
    })

    // An approval the agent already holds for this very call (a voluntary request, an exception): used once.
    if (gated?.kind === "approved") {
      if (ownerOpening !== undefined) return cannotAsk("holds an approval")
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
    if (ownerOpening !== undefined) return cannotAsk(why ?? "requires an approval")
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

export interface ResolvedImportedAuthority {
  allow: boolean
  wouldAsk: boolean
  fingerprint: string
}

/** Decision for a call without opening a card, consuming, or journaling (verifyOnly). It throws when it cannot tell. */
export async function resolveAuthority(opts: {
  alias: string
  toolName: string
  /** The name the caller used for the import, when it is not the alias. */
  calledAs?: string
  callerSessionId: string
  workspace: string
  registry: ImportedCallGuardOptions["registry"]
  exposedNames?: ImportedCallGuardOptions["exposedNames"]
  toolModes?: ImportedCallGuardOptions["toolModes"]
  actionGate?: ActionGate
  readOnlyHint?: boolean
  /** The arguments of the call: `approvals.rules` may read them. */
  args?: unknown
  /** The fact `server.identity` of the connection the call would reach. */
  serverIdentity?: string
  /** `approvals.rules`. Unset: the daemon's installed gate. */
  callGate?: CallGate
}): Promise<ResolvedImportedAuthority> {
  const { alias, toolName, callerSessionId } = opts
  const calledAs = opts.calledAs !== alias ? opts.calledAs : undefined
  const caller = opts.registry.get(callerSessionId)
  const scope = callerScopes.resolve(callerSessionId, opts.registry)
  const inherited = await readInheritedNow(inheritedFor(opts.registry, callerSessionId))
  const own = caller?.toolDenyGrants ?? []
  const carries = own.length > 0 || inherited !== undefined
  const refusal = namesOf(carries ? opts.exposedNames : undefined, alias, toolName, calledAs)
    .map(n => toolDenyRefusal(grantsForCall({ own, inherited, tool: n, sessionId: callerSessionId }), n, callerSessionId))
    .find(r => r !== undefined)
  const target = importedTarget(alias, toolName)
  const settings = opts.toolModes ?? (await configuredToolModes())
  const lines = [target, ...(calledAs !== undefined ? [importedTarget(calledAs, toolName)] : [])].map(t => resolveMode(settings, t, callerSessionId))
  const resolved = lines.find(line => line?.mode === "approve") ?? lines.find(line => line !== undefined)
  const hookRules = resolved?.mode === undefined ? loadHooksConfig(caller?.cwd ?? opts.workspace) : []
  const hooks = [toolName, ...[alias, ...(calledAs !== undefined ? [calledAs] : [])].map(name => `imported:${name}/${toolName}`)]
    .map(name => decideRule(hookRules, { tool: name }, "allow"))
    .filter(d => d.decision !== "allow")
  if (opts.actionGate && !opts.actionGate.peek) throw new Error("the action gate cannot be read without journaling")
  const action = opts.actionGate?.peek?.({ site: "imported", tool: target, callerSessionId, grantRefusal: refusal?.reason, readOnlyHint: opts.readOnlyHint })
  // The same question the guard puts to `approvals.rules`, as a peek: nothing opened, used or written.
  const hookDeny = hooks.find(d => d.decision === "deny")?.rule
  const ruled = await (opts.callGate ?? installedCallGate())?.check({
    site: "imported", target, payload: { alias, toolName, args: opts.args },
    category: "tool", categoryVerified: true,
    ...(opts.serverIdentity !== undefined ? { facts: { "server.identity": opts.serverIdentity } } : {}),
    sessionId: callerSessionId,
    ...(hookDeny !== undefined ? { hookDeny: { rule: hookDeny.id } } : {}),
    peek: true,
  })
  const rulesAnswer = ruled === undefined ? null
    : ruled.kind === "refuse" ? { kind: ruled.kind, code: ruled.refusal.code, ruleIds: ruled.refusal.ruleIds }
    : ruled.kind === "would-pass" ? { kind: ruled.kind, verdict: ruled.verdict, ruleIds: ruled.ruleIds }
    : ruled.kind === "ask" ? { kind: ruled.kind, facts: ruled.open.facts, ruleIds: ruled.open.intake.policyRuleIds ?? [] }
    : { kind: ruled.kind }
  const known = caller !== undefined && scope.kind !== "refused"
  const fingerprint = sha256Hex(canonicalPayloadFor({
    resolveModeLines: lines.map(line => (line === undefined ? null : { mode: line.mode, approver: line.approver ?? null })),
    rulesAnswer,
    hookRefusals: hooks.map(d => ({ rule: d.rule?.id ?? null, decision: d.decision })),
    launcherRefusals: refusal ? [refusal.reason] : [],
  }))
  const allow = known && refusal === undefined && action?.verdict !== "deny" && ruled?.kind !== "refuse" && !hooks.some(d => d.decision === "deny")
  const byRule = ruled?.kind === "ask" || ruled?.kind === "would-pass"
  const forcedAsk = action?.verdict === "ask" && (byRule || resolved?.mode !== "bypass")
  const wouldAsk = allow && (forcedAsk || hooks.length > 0 || ruled?.kind === "ask" || (!byRule && resolved?.mode === "approve"))
  return { allow, wouldAsk, fingerprint }
}
