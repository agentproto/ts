/**
 * The delivery to do, kept next to the approval it answers: `<approvals home>/<id>/delivery.json`.
 *
 * It is written (crash-durable, tmp + fsync + rename) when the request leaves `pending`, before the first
 * send, and rewritten at each step. A restart finds the entries still `queued` and replays them with the
 * same `deliveryId` and `messageId`; it never re-runs the action the approval was for. It holds no
 * credential, no address and no text written by another party: the message is rebuilt from the record.
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { writeFileDurableSync } from "../../durable-file.js"
import { approvalDirOf } from "../store.js"

export interface DeliveryEntry {
  approvalId: string
  /** Stable key of this one delivery (`ApprovalResumeContract.deliveryId`). */
  deliveryId: string
  /** Stable id of the message, the same on every replay. */
  messageId: string
  /** The conversation that asked, as proven when the request opened. */
  origin: string
  /**
   * `queued`: still to deliver. `delivered`: the transport accepted the message (not proof it was read).
   * `resumed`: proof the conversation took it up. `manual`: the origin cannot be reached; nothing more is
   * sent and a person has to carry the answer. `skipped`: an ended request (expired, cancelled) whose
   * conversation is stopped and was not restarted for it: a log line, nothing for a person to carry.
   */
  state: "queued" | "delivered" | "resumed" | "manual" | "skipped"
  /** Failed attempts so far. */
  attempts: number
  queuedAt: string
  /** The conversation the message was accepted by (the origin, or its proven continuation). */
  deliveredTo?: string
  deliveredAt?: string
  /** How the transport took it: `turn`, `steer`, `wait`, `interrupt`, `socket`, `inbox`, `job` ... */
  via?: string
  resumedAt?: string
  /** The last failure, kept so a failed send is never silent. Daemon-written text. */
  lastError?: string
  /** Why the entry is `manual`. */
  manualReason?: string
}

const pathOf = (homeDir: string, approvalId: string): string => join(approvalDirOf(homeDir, approvalId), "delivery.json")

export function readDelivery(homeDir: string, approvalId: string): DeliveryEntry | undefined {
  const file = pathOf(homeDir, approvalId)
  if (!existsSync(file)) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (typeof parsed !== "object" || parsed === null) return undefined
    const e = parsed as Partial<DeliveryEntry>
    if (
      e.approvalId !== approvalId || typeof e.deliveryId !== "string" || typeof e.messageId !== "string" ||
      typeof e.origin !== "string" || typeof e.queuedAt !== "string" || typeof e.attempts !== "number" ||
      !(e.state === "queued" || e.state === "delivered" || e.state === "resumed" || e.state === "manual" || e.state === "skipped")
    ) return undefined
    return e as DeliveryEntry
  } catch {
    return undefined
  }
}

/** Throws when the write fails: the caller must not go on as if the entry were kept. */
export function writeDelivery(homeDir: string, entry: DeliveryEntry): void {
  writeFileDurableSync(pathOf(homeDir, entry.approvalId), `${JSON.stringify(entry, null, 2)}\n`)
}
