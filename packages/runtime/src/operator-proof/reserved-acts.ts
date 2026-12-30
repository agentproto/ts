/**
 * Reserved acts: calls that only the operator should make, and that today
 * work for any caller who proves no session (AIP-46 rules 5 and 7).
 *
 * This module counts, and refuses what the operator closed (reads and unclassified calls included). For each reserved act, reached through an MCP
 * tool, an HTTP route or an accepted terminal WebSocket upgrade (counted once
 * per accepted connection, under `session_drive`), it counts the call by caller proof, and counts
 * separately the calls a host that stopped serving unproven callers as the
 * operator would have refused ("would have been refused"). By default nothing
 * is refused: the original handler runs. Only an act listed in
 * `defaults.identity.anonymousOperator` is refused (`decision.ts`, before the
 * handler), and only to a caller that is not a proven operator, session or scope.
 *
 * Counted: everything except a proven session (a proven operator, an
 * anonymous call, an invalid proof, and any claim: a claim carries no proof,
 * and rule 7 evaluates an external id as anonymous). `undeliveredClaims`
 * (claims from a live session that could not be given a token, rule 8) are shown
 * apart and are NOT part of `wouldBeRefused`: they must never be refused.
 * Counts are per boot, in memory.
 *
 * Many tools and routes are deliberately left `unclassified`: each one shows
 * under its own name in `via` (at most `MAX_VIA_LABELS` per act, the rest under
 * `other`), so nothing is hidden. The operator can close `unclassified` as a
 * whole. A test that pinned the list would break at every new tool.
 *
 * A known read (read-only tool, GET/HEAD route, MCP resource read) is counted
 * under `local_read`, and can be closed like the other acts. `byClient` says
 * which kind of client called, as its headers declare it: a label, never a proof.
 *
 * The counter and the refusal share one decision (`callVerdict`), so they
 * cannot disagree. The operator closes acts one at a time; a zero or a low
 * count for one act is not a green light for the others. A compound call answered `allow`
 * is judged elsewhere; this module says who called.
 *
 * `/mcp/orchestrator` is counted like `/mcp`, with the proof kind `scope`
 * (AIP-46 rule 9): a verified scope token is never "would have been refused".
 *
 * A tool that is neither in the table nor a known read (the action gate's
 * read list) is counted as `unclassified`, and so is an HTTP route with a
 * method other than GET/HEAD/OPTIONS that the route table does not know. A GET
 * or HEAD route is a `local_read`, except the open routes (`open-routes.ts`).
 */

import { appDoorRefusal } from "../apps/isolated/reach.js"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import { actsAsOperatorToday, type CallerProof, type CallerProofKind } from "./caller.js"
import { callerProofs, resetCallerProofs, startedAt, type ClaimClass } from "./counts.js"
import { anonymousOperatorProblem, anonymousOperatorSetting, type AnonymousOperatorSetting } from "./policy.js"
import { callVerdict, namingRequest, refusalFor, refusalCounts, resetRefusalCounts, type OperatorProofRequired } from "./decision.js"
import { currentCallerProof, currentClientKind } from "./context.js"
import { unaskedCommitRefusal } from "./policy-commit.js"
import { answeringProof } from "./judged-proof.js"
import { DEFAULT_REFUSED_ACTS } from "./acts.js"
import { tokenlessAcceptancesReport } from "./origin-acceptance.js"
import type { ClientKind } from "./client-kind.js"
import { READ_ONLY_NATIVE_TOOLS } from "../permissions/default-action-declarations.js"

export { RESERVED_ACT_IDS, type ReservedAct } from "./acts.js"
import { RESERVED_ACT_IDS, type ReservedAct } from "./acts.js"

/** MCP tool name -> the reserved act it performs. Checked against the real registrations by a test. */
export const ACT_OF_TOOL: Readonly<Record<string, ReservedAct>> = {
  approval_card_decide: "approval_card_decision", approval_card_list: "approval_card_decision", // the list hands out the decide tickets
  approval_cancel: "approval_card_decision",
  policy_ack: "approval_card_decision", // accepts a prepared commit
  permissions_respond: "permission_answer",
  workflow_escalation_resolve: "permission_answer", // approves a parked step in the owner's place
  config_set: "config_write",
  tool_modes_set: "config_write",
  agent_set_posture: "config_write",
  agent_set_prompt_policy: "config_write",
  agent_set_operator_label: "config_write",
  agent_set_model: "config_write",
  agent_set_effort: "config_write",
  telegram_bot_token_set: "config_write",
  agent_kill: "session_drive",
  agent_interrupt: "session_drive",
  agent_prompt: "session_drive",
  session_restart: "session_drive",
  session_continue_fresh: "session_drive",
  session_continue_interrupted: "session_drive",
  session_handoff: "session_drive",
  session_adopt: "session_drive",
  session_archive: "session_drive",
  session_unarchive: "session_drive",
  session_rename: "session_drive",
  session_set_keepalive: "session_drive",
  session_set_pinned: "session_drive",
  session_reorder_pinned: "session_drive",
  message_reply: "session_drive",
  session_mark_completed: "session_drive",
  session_migrate: "session_drive",
  session_queue_promote: "session_drive",
  session_queue_deliver: "session_drive",
  session_queue_drop: "session_drive",
  terminal_input: "session_drive",
  terminal_kill: "session_drive",
  message_send: "session_drive",
  command_execute: "host_exec_and_auth",
  file_write: "host_exec_and_auth", // the daemon writes outside the session's confinement
  file_delete: "host_exec_and_auth",
  device_revoke: "host_exec_and_auth",
  terminal_start: "host_exec_and_auth",
  sandbox_exec: "host_exec_and_auth",
  cron_create: "host_exec_and_auth",
  cron_update: "host_exec_and_auth",
  cron_run: "host_exec_and_auth",
  cron_delete: "host_exec_and_auth",
  routine_set_enabled: "host_exec_and_auth", // switches a routine on: it installs a host cron job
  workflow_run_file: "host_exec_and_auth",
  mcp_import: "host_exec_and_auth",
  mcp_login_start: "host_exec_and_auth",
  mcp_login_complete: "host_exec_and_auth",
  mcp_login_cancel: "host_exec_and_auth",
  app_install: "host_exec_and_auth",
  app_provision: "host_exec_and_auth",
  app_install_plan_apply: "host_exec_and_auth",
  remote_enable: "host_exec_and_auth",
  tunnel_create: "host_exec_and_auth",
  tunnel_login: "host_exec_and_auth",
  tunnel_delete: "host_exec_and_auth",
  tunnel_stop: "host_exec_and_auth",
  tunnel_revoke: "host_exec_and_auth",
  tunnel_add_hostname: "host_exec_and_auth",
  tunnel_remove_hostname: "host_exec_and_auth",
  remote_disable: "host_exec_and_auth",
  pair_confirm: "host_exec_and_auth",
  pair_offer: "host_exec_and_auth",
  pair_revoke: "host_exec_and_auth",
  pair_decline: "host_exec_and_auth",
  join_token_revoke: "host_exec_and_auth",
  sudo_request: "host_exec_and_auth",
  workflow_start: "host_exec_and_auth",
  workflow_cancel: "host_exec_and_auth",
  workflow_retry: "host_exec_and_auth",
  join_token_create: "host_exec_and_auth",
  device_add: "host_exec_and_auth",
  auth_profile_create: "host_exec_and_auth",
  auth_profile_update: "host_exec_and_auth",
  auth_profile_set_enabled: "host_exec_and_auth",
  auth_profile_refresh_models: "host_exec_and_auth",
  auth_profile_delete: "host_exec_and_auth",
  auth_profile_import: "host_exec_and_auth",
}

/** `agent_start` arguments that start a session as or for the operator, or with a protection changed. */
const LAUNCH_FIELDS_PRESENT = [
  "operator",
  "operatorLabel",
  "operatorDigest",
  "access",
  "posture",
  "mode",
  "hooks",
  "mcpServers",
  "allowPromptFrom",
  "permissionHold",
  "credentialRelay",
  "deviceBridge",
  "secrets",
  "auth",
] as const

function startsUnprotected(args: unknown): boolean {
  const first = Array.isArray(args) ? args[0] : undefined
  if (typeof first !== "object" || first === null) return false
  const a = first as Record<string, unknown>
  if (a.commandSandbox === "off") return true
  return LAUNCH_FIELDS_PRESENT.some(k => a[k] !== undefined)
}

export function reservedActOf(tool: string, args?: unknown): ReservedAct | undefined {
  if (tool === "agent_start") return startsUnprotected(args) ? "operator_launch" : undefined
  return ACT_OF_TOOL[tool]
}

/** The tools known to only read (the action gate's declared list). */
const KNOWN_READS: ReadonlySet<string> = new Set(READ_ONLY_NATIVE_TOOLS)

/**
 * The act a call counts under. A tool is a reserved act, or a known read
 * (not counted), or `unclassified`: so a new or renamed tool stays visible
 * without a change to the table.
 */
export function actOfCall(tool: string, args?: unknown): ReservedAct | undefined {
  return reservedActOf(tool, args) ?? (KNOWN_READS.has(tool) ? undefined : "unclassified")
}

/** The act a tool call is judged under: its own act, else `local_read` for a known read. */
export function gateActOf(tool: string, args?: unknown): ReservedAct {
  return actOfCall(tool, args) ?? "local_read"
}

export const isKnownRead = (tool: string): boolean => KNOWN_READS.has(tool)

/** The most distinct `via` labels kept per act; a call from further labels is counted under `other`. A refused call counts whatever path was asked for. */
export const MAX_VIA_LABELS = 64
export const OTHER_VIA = "other"

interface ActCounts {
  calls: number
  wouldBeRefused: number
  /** Claims from a live session that could not be given a token (rule 8): never to be refused. */
  undeliveredClaims: number
  byProof: Partial<Record<CallerProofKind, number>>
  claimClasses: Partial<Record<ClaimClass, number>>
  /** Calls through a paired device's channel, by origin (`paired:<short code>`). */
  pairedOrigins: Record<string, number>
  /** Which kind of client called, as the client declares it (a count label, never a proof). */
  byClient: Partial<Record<ClientKind, number>>
  /** Where the calls came from: a tool name or `METHOD /route`. */
  via: Record<string, number>
}

const fresh = (): ActCounts => ({ calls: 0, wouldBeRefused: 0, undeliveredClaims: 0, byProof: {}, claimClasses: {}, pairedOrigins: {}, byClient: {}, via: {} })
const counts = new Map<ReservedAct, ActCounts>()
const registered = new Set<string>()

/** Count one reserved act reached by a call of this proof. */
export function observeReservedAct(act: ReservedAct, proof: CallerProof | undefined, via: string, client?: ClientKind): void {
  if (!proof || !actsAsOperatorToday(proof)) return
  const c = counts.get(act) ?? fresh()
  c.calls++
  c.byProof[proof.kind] = (c.byProof[proof.kind] ?? 0) + 1
  const label = Object.prototype.hasOwnProperty.call(c.via, via) || Object.keys(c.via).length < MAX_VIA_LABELS ? via : OTHER_VIA
  c.via[label] = (c.via[label] ?? 0) + 1
  if (client) c.byClient[client] = (c.byClient[client] ?? 0) + 1
  if (proof.kind === "paired") c.pairedOrigins[proof.origin] = (c.pairedOrigins[proof.origin] ?? 0) + 1
  const verdict = callVerdict(proof)
  if (verdict.claimClass) {
    c.claimClasses[verdict.claimClass] = (c.claimClasses[verdict.claimClass] ?? 0) + 1
    if (verdict.claimClass === "undelivered") c.undeliveredClaims++
  }
  if (verdict.refuse) c.wouldBeRefused++
  counts.set(act, c)
}

/** The result of a refused tool call: an MCP error carrying the stable refusal body. */
export function refusedToolResult(refusal: OperatorProofRequired): { isError: true; content: { type: "text"; text: string }[] } {
  return { isError: true, content: [{ type: "text", text: JSON.stringify(refusal) }] }
}

/** The approval cards and a policy's commit: a session's own token is not the owner's answer, so only the operator or a paired device passes. */
const OWNER_ONLY_TOOLS: ReadonlySet<string> = new Set(["approval_card_decide", "approval_card_list", "policy_ack"])

/**
 * Count reserved-act calls on a server's tool registrations, and refuse the
 * acts the operator closed (`defaults.identity.anonymousOperator`) to a call
 * without proof, before the handler runs: a refused call gets the stable
 * `operator_proof_required` result and its handler is not called. The handler
 * is the last argument of `tool()` / `registerTool()`; with no closed act it
 * is always called, as it came.
 * Every registered name is remembered so a test can check the table above
 * against the tools that really exist.
 */
export function withReservedActCounting(server: McpServer): McpServer {
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "tool" || prop === "registerTool") {
        return (name: string, ...rest: unknown[]): unknown => {
          registered.add(name)
          const last = rest.length - 1
          const handler = rest[last]
          if (typeof handler === "function") {
            rest[last] = async (...args: unknown[]): Promise<unknown> => {
              // An app served on its own origin is reached from its own origin only: before anything is counted, created or detached.
              const door = appDoorRefusal(name, args[0])
              if (door) return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: door.code, message: door.message }) }] }
              const act = gateActOf(name, args)
              const proof = DEFAULT_REFUSED_ACTS.includes(act) ? answeringProof() : currentCallerProof()
              observeReservedAct(act, proof, name, currentClientKind())
              // `policy_attach` is judged by what it attaches.
              const refusal = (await refusalFor(act, proof, OWNER_ONLY_TOOLS.has(name))) ?? (name === "policy_attach" ? await unaskedCommitRefusal(args[0]) : undefined)
              if (refusal) return refusedToolResult(namingRequest(refusal, (args[0] as { approvalId?: unknown; id?: unknown } | undefined)?.approvalId ?? (args[0] as { id?: unknown } | undefined)?.id))
              return (handler as (...a: unknown[]) => unknown)(...args)
            }
          }
          return (Reflect.get(target, prop, receiver) as (n: string, ...r: unknown[]) => unknown).call(target, name, ...rest)
        }
      }
      if (prop === "resource" || prop === "registerResource") {
        // A resource read can carry a panel's credentials: it is judged like a read, before the handler renders anything.
        return (name: string, ...rest: unknown[]): unknown => {
          const last = rest.length - 1
          const handler = rest[last]
          if (typeof handler === "function") {
            rest[last] = async (...args: unknown[]): Promise<unknown> => {
              const proof = currentCallerProof()
              observeReservedAct("local_read", proof, "resources/read", currentClientKind())
              const refusal = await refusalFor("local_read", proof)
              if (refusal) throw new Error(JSON.stringify(refusal))
              return (handler as (...a: unknown[]) => unknown)(...args)
            }
          }
          return (Reflect.get(target, prop, receiver) as (n: string, ...r: unknown[]) => unknown).call(target, name, ...rest)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}

/** Tool names that went through {@link withReservedActCounting} in this process. */
export function countedToolNames(): ReadonlySet<string> {
  return registered
}

/** The `GET /identity` fields: counts only, never a secret, proof, token or session id. */
export function reservedActsReport(): {
  reservedActs: Record<string, ActCounts>
  callerProofs: Partial<Record<CallerProofKind, number>>
  reservedActsSince: string
  anonymousOperatorRefusals: Record<string, { total: number; byProof: Record<string, number> }>
} {
  const reservedActs: Record<string, ActCounts> = {}
  for (const act of RESERVED_ACT_IDS) {
    const c = counts.get(act)
    reservedActs[act] = c ? { ...c, byProof: { ...c.byProof }, claimClasses: { ...c.claimClasses }, pairedOrigins: { ...c.pairedOrigins }, byClient: { ...c.byClient }, via: { ...c.via } } : fresh()
  }
  return { reservedActs, callerProofs: { ...callerProofs }, reservedActsSince: startedAt, anonymousOperatorRefusals: refusalCounts() }
}

/** The report plus the active setting (`anonymousOperator`), read now. */
export async function reservedActsReportFresh(): Promise<ReturnType<typeof reservedActsReport> & ReturnType<typeof tokenlessAcceptancesReport> & { anonymousOperator: AnonymousOperatorSetting; anonymousOperatorProblem: string | null }> {
  const anonymousOperator = await anonymousOperatorSetting()
  return { ...reservedActsReport(), anonymousOperator, anonymousOperatorProblem: anonymousOperatorProblem() ?? null, ...tokenlessAcceptancesReport() }
}

/** Test helper: forget every count and every remembered tool name. */
export function resetReservedActCounts(): void {
  counts.clear()
  registered.clear()
  resetCallerProofs()
  resetRefusalCounts()
}
