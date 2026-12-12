/**
 * The one REACH message for an approval, built from the record: no producer
 * writes it, and nothing in it is specific to an adapter.
 */

import { reachContentFromPreview, type ReachMessage } from "@agentproto/reach"

import type { ApprovalRecord } from "../approvals/types.js"
import type { PendingPermission } from "../sessions/types.js"

export const APPROVAL_ASK_OPTIONS = ["approve", "deny"] as const

export function approvalDedupeKey(approvalId: string): string {
  return `approval:${approvalId}`
}

/** A re-presentation of an approval's ask: the same subject (same
 *  `dedupeKey`), a higher ordinal, and the reminder text (age, what it blocks). */
export interface ApprovalRepresentation {
  ordinal: number
  reminder: string
}

/** Title of the section that carries a reminder's text. */
export const REMINDER_SECTION_TITLE = "Reminder"

export function buildApprovalReachMessage(record: ApprovalRecord, representation?: ApprovalRepresentation): ReachMessage {
  // The session asked for: the recorded origin (an app relaying for a
  // session), else the requesting session of an older record.
  const sessionId =
    record.originSessionId ?? ("sessionId" in record.requestedBy ? record.requestedBy.sessionId : undefined)
  const content = reachContentFromPreview(record.preview, record.title)
  return {
    ...content,
    ...(representation
      ? {
          summary: `Reminder ${representation.ordinal - 1}: ${content.summary}`,
          sections: [{ title: REMINDER_SECTION_TITLE, text: representation.reminder }, ...(content.sections ?? [])],
          ordinal: representation.ordinal,
        }
      : {}),
    intent: "ask",
    to: "owner",
    urgency: record.reach ? record.reach.urgency : "normal",
    dedupeKey: approvalDedupeKey(record.id),
    ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    source: {
      kind: record.kind,
      ...(record.appId ? { appId: record.appId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(record.wake?.agent ? { label: record.wake.agent } : {}),
    },
    ask: { ref: record.id, options: [...APPROVAL_ASK_OPTIONS] },
  }
}

/** The dedupeKey of a `permission` ask: the ref is the permission id. */
export function permissionDedupeKey(permissionId: string): string {
  return `permission:${permissionId}`
}

/** Longest tool input shown on a permission card. */
const PERMISSION_INPUT_MAX_CHARS = 2400

function permissionInputText(p: PendingPermission): string | undefined {
  const raw = p.rawInput as { args?: unknown } | undefined
  const payload = raw && typeof raw === "object" && "args" in raw ? raw.args : p.rawInput
  if (payload === undefined) return undefined
  let body: string
  try {
    body = JSON.stringify(payload, null, 2) ?? String(payload)
  } catch {
    body = String(payload)
  }
  return body.length > PERMISSION_INPUT_MAX_CHARS ? `${body.slice(0, PERMISSION_INPUT_MAX_CHARS)}\n... (truncated)` : body
}

/**
 * The one REACH message for a parked tool permission, built by the host from
 * the pending permission: the tool, the session and the input. The options
 * are the driver's own option ids; a permission ask is not an AIP-7 approval
 * (no pinned payload, no signature) and it fails closed when it expires.
 * A structured question is not an authorization and gets no such message.
 */
export function buildPermissionReachMessage(permission: PendingPermission): ReachMessage | undefined {
  if (permission.question !== undefined) return undefined
  const tool = permission.toolName ?? "tool call"
  const input = permissionInputText(permission)
  return {
    summary: `Approval needed: ${tool}`,
    sections: [
      { title: "Session", text: permission.sessionId },
      { title: "Input", text: input ?? permission.text },
    ],
    intent: "ask",
    to: "owner",
    urgency: "normal",
    dedupeKey: permissionDedupeKey(permission.id),
    source: { kind: "permission", sessionId: permission.sessionId },
    ask: { ref: permission.id, options: permission.options.map(o => o.optionId) },
  }
}
