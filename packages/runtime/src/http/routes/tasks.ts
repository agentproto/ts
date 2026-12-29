import { type IncomingMessage, type ServerResponse } from "node:http"
import type { GateSpec } from "../../orchestration/supervisor.js"
import { buildInflightView, INFLIGHT_DEFAULT_STALE_DAYS, type InflightSessionLookup } from "../../orchestration/task-views.js"
import { isClosedTaskStatus, parseTaskStatus } from "../../orchestration/task-ledger.js"
import type { TaskArtifactLink, TaskCaller, TaskCreateInput, TaskLedger, TaskUpdateInput, TaskWriteResult } from "../../orchestration/task-ledger.js"
import { isJsonRecord, isStringRecord } from "../http-json-guards.js"
import { readJsonBody } from "../http-request-body.js"

/**
 * /tasks routes — the Task ledger's REST surface (human-UI write path).
 * Returns `true` when it handled the request so the dispatcher skips the
 * 404 path.
 *
 *   GET   /tasks                → { boardId, tasks: TaskRecord[], closedExcluded, otherBoards }
 *         ?boardId=&status=&includeClosed=1
 *   GET   /tasks/inflight       → { boardId, inProgress, toResume, waiting, blocked, toDecide, toConfirm }
 *         ?boardId=&staleDays=    (read-only; same board visibility as GET /tasks)
 *   POST  /tasks                → 201 TaskRecord (create)
 *   GET   /tasks/:id            → TaskRecord | 404
 *   PATCH /tasks/:id            → 200 { task, verifying? }
 *                                 | 409 { conflict: true, current }
 *                                 | 400 { error }
 *
 * Thin adapters over the same TaskLedger the MCP `task_create/list/claim/
 * update` tools call — no duplicated state-machine logic between the two
 * transports (the /policies pattern). Every write takes/returns `rev`; a
 * CAS miss is 409 with the current record so the caller rebases. There is
 * no separate claim route: a REST claim is `PATCH {rev, owner, status:
 * "in_progress"}` in operator context, which may assign anyone.
 */

/** Minimal structural check for a `verify` gate spec arriving over REST —
 *  shell (`command`) or judge (`judge.adapter` + `judge.prompt`). The
 *  ledger reuses the supervisor's GateSpec verbatim, so this only needs to
 *  reject non-gate shapes, not re-validate every field. */
export function isGateSpecShape(value: unknown): value is GateSpec {
  if (!isJsonRecord(value)) return false
  if ("judge" in value) {
    return (
      isJsonRecord(value.judge) &&
      typeof value.judge.adapter === "string" &&
      typeof value.judge.prompt === "string"
    )
  }
  return typeof value.command === "string"
}

/** Structural narrow for a `TaskArtifactLink` arriving over REST — mirrors
 *  `task-tools.ts`'s `taskArtifactLinkSchema` union. */
export function isTaskArtifactLink(value: unknown): value is TaskArtifactLink {
  if (!isJsonRecord(value)) return false
  if ("approvalId" in value) return typeof value.approvalId === "string"
  return (
    typeof value.sessionId === "string" &&
    typeof value.key === "string" &&
    typeof value.sha256 === "string"
  )
}

/** Narrow a `hold` body to `{ kind, reason }` with a valid kind, else undefined. */
function parseHoldInput(value: unknown): NonNullable<TaskUpdateInput["hold"]> | undefined {
  if (!isJsonRecord(value) || typeof value.reason !== "string" || value.reason.length === 0) return undefined
  if (value.kind === "needs-input" || value.kind === "external") {
    return { kind: value.kind, reason: value.reason }
  }
  return undefined
}

export async function handleTasks(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  ledger: TaskLedger,
  sessions?: InflightSessionLookup,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  // HTTP callers are operator context — see the dispatcher comment.
  const caller: TaskCaller = { kind: "operator" }

  const writeResult = (result: TaskWriteResult, createdStatus = 200): void => {
    if (result.ok) {
      json(createdStatus, {
        task: result.task,
        ...(result.verifying ? { verifying: true } : {}),
        ...(result.existing ? { existing: true } : {}),
      })
      return
    }
    if (result.conflict) {
      json(409, { conflict: true, current: result.current })
      return
    }
    json(result.code === "idempotency_key_closed" ? 409 : 400, {
      error: result.error,
      ...(result.code ? { code: result.code } : {}),
      ...(result.taskId ? { taskId: result.taskId } : {}),
      ...(result.status ? { status: result.status } : {}),
    })
  }

  if (path === "/tasks" && req.method === "GET") {
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const boardId = qs.get("boardId")
    const status = parseTaskStatus(qs.get("status"))
    const includeClosed =
      qs.get("includeClosed") === "1" || qs.get("includeClosed") === "true"
    const filter = {
      ...(boardId !== null ? { boardId } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(includeClosed ? { includeClosed } : {}),
    }
    const resolvedBoard = ledger.resolveBoardId(caller, boardId ?? undefined)
    let closedExcluded = 0
    let otherBoards = 0
    // This route acts as operator, so it can count all boards in the snapshot.
    for (const task of ledger.snapshot()) {
      if (task.boardId !== resolvedBoard) otherBoards++
      else if (!includeClosed && status === undefined && isClosedTaskStatus(task.status)) closedExcluded++
    }
    json(200, { boardId: resolvedBoard, tasks: ledger.list(filter, caller), closedExcluded, otherBoards })
    return true
  }

  if (path === "/tasks/inflight" && req.method === "GET") {
    const reqUrl = req.url ?? ""
    const qs = new URLSearchParams(
      reqUrl.includes("?") ? reqUrl.slice(reqUrl.indexOf("?") + 1) : "",
    )
    const boardId = qs.get("boardId")
    const staleRaw = Number(qs.get("staleDays"))
    const staleDays =
      Number.isInteger(staleRaw) && staleRaw >= 1 ? staleRaw : INFLIGHT_DEFAULT_STALE_DAYS
    const open = ledger.list(boardId !== null ? { boardId } : {}, caller)
    json(200, {
      boardId: ledger.resolveBoardId(caller, boardId ?? undefined),
      ...buildInflightView(open, { staleDays, ...(sessions ? { sessions } : {}) }),
    })
    return true
  }

  if (path === "/tasks" && req.method === "POST") {
    const body = await readJsonBody(req)
    if (!isJsonRecord(body)) {
      json(400, { error: "invalid_body" })
      return true
    }
    if (typeof body.title !== "string" || body.title.trim().length === 0) {
      json(400, { error: "missing_title", message: "body must include a non-empty `title`" })
      return true
    }
    const input: TaskCreateInput = {
      title: body.title,
      ...(typeof body.description === "string" ? { description: body.description } : {}),
      ...(typeof body.boardId === "string" ? { boardId: body.boardId } : {}),
      ...(typeof body.owner === "string" ? { owner: body.owner } : {}),
      ...(Array.isArray(body.blockedBy)
        ? { blockedBy: body.blockedBy.filter((t): t is string => typeof t === "string") }
        : {}),
      ...(isGateSpecShape(body.verify) ? { verify: body.verify } : {}),
      ...(isStringRecord(body.meta) ? { meta: body.meta } : {}),
      ...(typeof body.idempotencyKey === "string" && body.idempotencyKey ? { idempotencyKey: body.idempotencyKey } : {}),
      ...(typeof body.expiresAt === "string" ? { expiresAt: body.expiresAt } : {}),
    }
    const result = ledger.create(input, caller)
    writeResult(result, result.ok && result.existing ? 200 : 201)
    return true
  }

  // /tasks/:id
  const idMatch = path.match(/^\/tasks\/([^/]+)$/)
  if (!idMatch) return false
  const taskId = decodeURIComponent(idMatch[1] ?? "")
  if (!taskId) return false

  if (req.method === "GET") {
    const task = ledger.get(taskId, caller)
    if (!task) {
      json(404, { error: "task_not_found", taskId })
      return true
    }
    json(200, task)
    return true
  }

  if (req.method === "PATCH") {
    const body = await readJsonBody(req)
    if (!isJsonRecord(body)) {
      json(400, { error: "invalid_body" })
      return true
    }
    const b = body
    if (typeof b.rev !== "number" || !Number.isInteger(b.rev) || b.rev < 0) {
      json(400, { error: "missing_rev", message: "body must include the integer `rev` last read" })
      return true
    }
    if (!ledger.get(taskId, caller)) {
      json(404, { error: "task_not_found", taskId })
      return true
    }
    const status = typeof b.status === "string" ? parseTaskStatus(b.status) : undefined
    if (typeof b.status === "string" && status === undefined) {
      json(400, { error: "invalid_status", message: `unknown status "${b.status}"` })
      return true
    }
    const evidence =
      b.evidence &&
      typeof b.evidence === "object" &&
      "policyId" in b.evidence &&
      typeof b.evidence.policyId === "string"
        ? { policyId: b.evidence.policyId }
        : undefined
    if (
      b.approvalIds !== undefined &&
      !(Array.isArray(b.approvalIds) && b.approvalIds.every(t => typeof t === "string"))
    ) {
      json(400, { error: "invalid_approval_ids", message: "`approvalIds` must be an array of strings" })
      return true
    }
    if (
      b.artifacts !== undefined &&
      !(Array.isArray(b.artifacts) && b.artifacts.every(isTaskArtifactLink))
    ) {
      json(400, {
        error: "invalid_artifacts",
        message: "`artifacts` must be an array of { sessionId, key, sha256 } or { approvalId }",
      })
      return true
    }
    const hold = b.hold === null ? null : parseHoldInput(b.hold)
    if (b.hold !== undefined && hold === undefined) {
      json(400, { error: "invalid_hold", message: "`hold` must be null or { kind: needs-input|external, reason }" })
      return true
    }
    const approvalIds = b.approvalIds as string[] | undefined
    const artifacts = b.artifacts as TaskArtifactLink[] | undefined
    const input: TaskUpdateInput = {
      taskId,
      rev: b.rev,
      ...(status !== undefined ? { status } : {}),
      ...(typeof b.title === "string" ? { title: b.title } : {}),
      ...(typeof b.description === "string" ? { description: b.description } : {}),
      ...(Array.isArray(b.blockedBy)
        ? { blockedBy: b.blockedBy.filter((t): t is string => typeof t === "string") }
        : {}),
      ...(typeof b.owner === "string" || b.owner === null ? { owner: b.owner } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      ...(typeof b.note === "string" ? { note: b.note } : {}),
      ...(approvalIds !== undefined ? { approvalIds } : {}),
      ...(artifacts !== undefined ? { artifacts } : {}),
      ...(hold !== undefined ? { hold } : {}),
    }
    writeResult(ledger.update(input, caller))
    return true
  }

  json(405, { error: "method_not_allowed", message: "GET or PATCH only" })
  return true
}
