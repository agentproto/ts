import { type IncomingMessage, type ServerResponse } from "node:http"
import type { SessionsRegistry } from "../../sessions/types.js"
import { monitorPolicyWait } from "../../orchestration/orchestration-tools.js"
import { policyWatchesSession } from "../../orchestration/supervisor.js"
import type { CompletionPolicySupervisor, AttachPolicyInput } from "../../orchestration/supervisor.js"
import { clampInt } from "../http-session-streams.js"
import { readJsonBody } from "../http-request-body.js"
import { unaskedCommitRefusal } from "../../operator-proof/policy-commit.js"

/**
 * /policies routes — attach, list, cancel, ack, and blocking-wait for
 * completion policies. Returns `true` when it handled the request so
 * the dispatcher skips the 404 path.
 *
 *   POST /policies              → attach a policy (PolicyRunState)
 *   GET  /policies              → { policies: PolicyRunState[] }
 *        ?sessionId=<id>        → only policies watching that session
 *                                 (its `sessionId` or any fan-in member)
 *   POST /policies/:id/cancel   → { policyId, status }
 *   POST /policies/:id/ack      → { policyId, status, sha?, error? }
 *   GET  /policies/:id/wait     → block until the policy resolves, then
 *                                 return the full PolicyRunState. Same
 *                                 shape the MCP `policy_status` tool
 *                                 returns. `{timedOut:true}` when
 *                                 `timeoutMs` elapses with no resolution.
 *
 * Thin adapters over the same CompletionPolicySupervisor the MCP
 * `policy_attach/status/cancel/ack/list` tools call — no duplicated
 * policy-state-machine logic between the two transports. Only mounted
 * when a supervisor is wired (the dispatcher guards on `opts.supervisor`).
 */
export async function handlePolicies(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  supervisor: CompletionPolicySupervisor,
  registry?: SessionsRegistry,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/policies" && req.method === "GET") {
    // `?sessionId=<id>` answers the reverse question — which policies are
    // attached to this session — matching its single `sessionId` or any
    // member of its fan-in `sessionIds` group. Absent → the full list,
    // unchanged.
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const sessionId = qs.get("sessionId")
    const policies = supervisor.list()
    json(200, {
      policies:
        sessionId === null
          ? policies
          : policies.filter(p => policyWatchesSession(p, sessionId)),
    })
    return true
  }

  if (path === "/policies" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!body || typeof body !== "object") {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body as Record<string, unknown>
    const sessionId = typeof b.sessionId === "string" ? b.sessionId : undefined
    const sessionIds = Array.isArray(b.sessionIds)
      ? b.sessionIds.filter((s): s is string => typeof s === "string")
      : undefined
    if (!sessionId && !(sessionIds && sessionIds.length > 0)) {
      json(400, {
        error: "missing_sessions",
        message: "body must include `sessionId` or a non-empty `sessionIds`",
      })
      return true
    }
    const then = b.then as "emit" | "commit"
    if (then !== "emit" && then !== "commit") {
      json(400, { error: "invalid_then", message: 'body.then must be "emit" or "commit"' })
      return true
    }
    if (then === "commit" && !b.commit) {
      json(400, {
        error: "missing_commit",
        message: 'then:"commit" requires a `commit` spec',
      })
      return true
    }
    const refusal = await unaskedCommitRefusal(b)
    if (refusal) {
      json(403, refusal)
      return true
    }
    try {
      const state = supervisor.attach({
        ...(sessionId ? { sessionId } : {}),
        ...(sessionIds && sessionIds.length > 0 ? { sessionIds } : {}),
        ...(b.gate ? { gate: b.gate as AttachPolicyInput["gate"] } : {}),
        then,
        ...(b.commit ? { commit: b.commit as AttachPolicyInput["commit"] } : {}),
        ...(b.onFail ? { onFail: b.onFail as AttachPolicyInput["onFail"] } : {}),
        ...(b.next ? { next: b.next as AttachPolicyInput["next"] } : {}),
      })
      json(201, state)
    } catch (err) {
      json(400, {
        error: "attach_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  // /policies/:id/cancel
  const cancelMatch = path.match(/^\/policies\/([^/]+)\/cancel$/)
  if (cancelMatch && req.method === "POST") {
    const policyId = decodeURIComponent(cancelMatch[1] ?? "")
    if (!supervisor.getStatus(policyId)) {
      json(404, { error: "policy_not_found", policyId })
      return true
    }
    supervisor.cancel(policyId)
    const state = supervisor.getStatus(policyId)
    json(200, { policyId, status: state?.status ?? "not_found" })
    return true
  }

  // /policies/:id/ack
  const ackMatch = path.match(/^\/policies\/([^/]+)\/ack$/)
  if (ackMatch && req.method === "POST") {
    const policyId = decodeURIComponent(ackMatch[1] ?? "")
    const body = await readJsonBody(req)
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
    const approve = typeof b.approve === "boolean" ? b.approve : undefined
    if (approve === undefined) {
      json(400, { error: "missing_approve", message: "body must include boolean `approve`" })
      return true
    }
    const state = await supervisor.ack(policyId, approve)
    if (!state) {
      json(404, { error: "policy_not_found", policyId })
      return true
    }
    json(200, {
      policyId: state.policyId,
      status: state.status,
      ...(state.commitSha ? { sha: state.commitSha } : {}),
      ...(state.error ? { error: state.error } : {}),
    })
    return true
  }

  // /policies/:id/wait — block until the named completion policy
  // transitions out of watching/queued/gating/nudging (i.e. reaches
  // done/blocked/awaiting-ack/cancelled), then return the full
  // PolicyRunState. Query params: timeoutMs=<n> (default 25000, cap
  // 55000 to stay under typical HTTP client/proxy timeouts; the CLI
  // chains multiple calls for longer budgets). Read-only GET — no auth
  // gate, same policy as the other /sessions read routes.
  const waitMatch = path.match(/^\/policies\/([^/]+)\/wait$/)
  if (!waitMatch) return false
  const policyId = decodeURIComponent(waitMatch[1] ?? "")
  if (!policyId) return false
  if (req.method !== "GET") {
    json(405, { error: "method_not_allowed", message: "GET only" })
    return true
  }

  // Fast 404 when the policy doesn't exist at all — no point blocking.
  const current = supervisor.getStatus(policyId)
  if (!current) {
    json(404, { error: "policy_not_found", policyId })
    return true
  }

  const reqUrl = req.url ?? ""
  const qs = new URLSearchParams(
    reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
  )
  const timeoutMs = clampInt(qs.get("timeoutMs"), 25_000, 1_000, 55_000)

  const result = await monitorPolicyWait({
    supervisor,
    policyId,
    timeoutMs,
  })
  // monitorPolicyWait returns `{timedOut:false, state}` on resolution, or
  // `{timedOut:true}` on timeout. Forward the full PolicyRunState for parity
  // with policy_status — including the `awaitingQuestions` enrichment the
  // MCP policy_status tool applies (harness-parity): cross-reference the
  // watched sessions' live awaitingQuestion so a REST caller can tell
  // "stuck on a question" from "still legitimately running".
  if ("timedOut" in result && result.timedOut) {
    json(200, { timedOut: true, policyId })
    return true
  }
  const state = result.state
  if (registry) {
    const awaitingQuestions = state.sessionIds
      .map(id => ({ sessionId: id, desc: registry.get(id) }))
      .filter((s): s is { sessionId: string; desc: NonNullable<ReturnType<typeof registry.get>> } => !!s.desc?.awaitingInput)
      .map(s => ({ sessionId: s.sessionId, question: s.desc.awaitingQuestion }))
    if (awaitingQuestions.length > 0) {
      json(200, { ...state, awaitingQuestions })
      return true
    }
  }
  json(200, state)
  return true
}
