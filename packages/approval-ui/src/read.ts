/**
 * Tolerant readers for what the daemon serves. They read the derived `view`
 * the daemon attaches to each record and compute nothing: a field that is
 * missing stays missing and is shown as `unknown`. A malformed entry never
 * throws and a well-formed one is never dropped for a value this package does
 * not know.
 */

import type { ApprovalItem, ApprovalRequester, ApprovalSourceView } from "./types.js"

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)

function readSource(v: unknown): ApprovalSourceView | undefined {
  if (!isRecord(v)) return undefined
  const type = str(v.type)
  if (type === undefined || type === "") return undefined
  // Verified only when the daemon said so, as the boolean `true`: nothing is deduced.
  return { type, id: str(v.id) ?? "", verified: v.verified === true }
}

function readRequester(raw: Record<string, unknown>): ApprovalRequester | undefined {
  const by = raw.requestedBy
  if (!isRecord(by)) return undefined
  const sessionId = str(by.sessionId)
  if (sessionId !== undefined && sessionId !== "") {
    const agentId = str(by.agentId)
    // The operator counts only when a session opened the request: `declaredOperator`, and an
    // `originOperator` on a request no session opened, are hints the sender gave, never an identity.
    const operator = str(raw.originOperator)
    return {
      kind: "session",
      sessionId,
      ...(agentId ? { agentId } : {}),
      ...(operator ? { operator } : {}),
    }
  }
  if (isRecord(by.appDevice)) {
    const appId = str(by.appDevice.appId)
    const deviceId = str(by.appDevice.deviceId)
    if (appId !== undefined && appId !== "" && deviceId !== undefined && /^[0-9a-f]{64}$/.test(deviceId)) return { kind: "appDevice", appId, deviceShort: deviceId.slice(0, 12) }
    return { kind: "unrecognised" }
  }
  if (by.operator === true && Object.keys(by).length === 1) return { kind: "operator" }
  // Anything else is a requester this page does not know: never read as the operator.
  return { kind: "unrecognised" }
}

/** One record of `GET /approvals` or `GET /approvals/:id`, or `undefined` when it has no id. */
export function readApproval(raw: unknown): ApprovalItem | undefined {
  if (!isRecord(raw)) return undefined
  const id = str(raw.id)
  if (id === undefined || id === "") return undefined
  const view = isRecord(raw.view) ? raw.view : {}
  const source = readSource(view.source)
  const category = str(view.category)
  const state = str(view.state)
  const control = str(view.control)
  const reason = str(view.reason)
  const target = str(view.target) ?? str(raw.target)
  const requester = readRequester(raw)
  const kind = str(raw.kind)
  // A request a session opened stores that session's own id in `originSessionId`: it is the requester,
  // not a second session. Only a request no session opened can be "for" a session the sender named.
  const forSession = requester?.kind === "session" ? undefined : str(raw.originSessionId)
  const requestedAt = str(raw.requestedAt)
  const expiresAt = str(raw.expiresAt)
  const appId = str(raw.appId)
  const withheld = str(raw.withheld)
  return {
    id,
    title: str(raw.title) ?? "",
    categoryVerified: view.categoryVerified === true,
    ...(category !== undefined ? { category } : {}),
    ...(kind !== undefined && kind !== "" ? { kind } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(control !== undefined ? { control } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(source ? { source } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(requester ? { requester } : {}),
    ...(forSession ? { forSession } : {}),
    ...(raw.preview !== undefined ? { preview: raw.preview } : {}),
    ...(requestedAt !== undefined ? { requestedAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(appId !== undefined && appId !== "" ? { appId } : {}),
    ...(withheld !== undefined && withheld !== "" ? { withheld } : {}),
  }
}

/** The body of `GET /approvals` (`{ approvals: [...] }`, or the bare array). Entries that are not records are skipped. */
export function readApprovalList(body: unknown): ApprovalItem[] {
  const list = Array.isArray(body) ? body : isRecord(body) && Array.isArray(body.approvals) ? body.approvals : []
  const items: ApprovalItem[] = []
  for (const entry of list) {
    const item = readApproval(entry)
    if (item) items.push(item)
  }
  return items
}
