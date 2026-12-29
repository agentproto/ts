/**
 * The audit of the phone connection access: time, action, service, result, Telegram account id and the verified network address. Nothing else.
 * A line never carries a code, an official link, a secret, a Telegram proof, a page key or a raw output: every field is a fixed word, digits,
 * or an address, and anything that does not fit is dropped (a field) or printed as a fixed word (a value), never echoed.
 *
 * This file imports nothing from the gate, the address or the listener.
 */

import { appendFileSync, closeSync, fstatSync, openSync, constants } from "node:fs"

export const AUDIT_ACTIONS = ["exchange", "redeem", "check", "revoke", "close", "allow", "start", "input", "cancel", "state"] as const
export type AuditAction = (typeof AUDIT_ACTIONS)[number]

/** Fixed words for a refusal; the only free-looking field of a line. */
export const AUDIT_REASONS = [
  "switch_off", "not_owner", "bad_proof", "stale_proof", "future_proof", "group_chat", "proof_bound_elsewhere",
  "opening_closed", "bad_instance", "code_unknown_or_used_or_expired", "key_unknown_or_expired", "access_withdrawn", "table_full",
  "internal_error", "revoked", "rate_limited",
] as const
export type AuditReason = (typeof AUDIT_REASONS)[number]

export interface PhoneConnectAuditEntry {
  action: AuditAction
  ok: boolean
  reason?: AuditReason
  /** The connecting service (`claude`, `chatgpt`, …): a plain slug. */
  service?: string
  telegramUserId?: string
  /** The address the tunnel entry reported; never one a request header named. */
  peer?: string
}

export type PhoneConnectAuditSink = (line: string) => void

const ACTION_SET = new Set<string>(AUDIT_ACTIONS)
const REASON_SET = new Set<string>(AUDIT_REASONS)
const SERVICE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const ID_RE = /^\d{1,20}$/
const PEER_RE = /^[0-9a-fA-F:.]{1,45}$/

/** The single line written for an entry (JSON): sanitized field by field. */
export function auditLine(entry: PhoneConnectAuditEntry, nowMs: number): string {
  const out: Record<string, unknown> = {
    at: new Date(nowMs).toISOString(),
    action: ACTION_SET.has(entry.action) ? entry.action : "(unknown)",
    ok: entry.ok === true,
  }
  if (entry.reason !== undefined) out.reason = REASON_SET.has(entry.reason) ? entry.reason : "(unprintable)"
  if (entry.service !== undefined) out.service = SERVICE_RE.test(entry.service) ? entry.service : "(unprintable)"
  if (entry.telegramUserId !== undefined) out.telegramUserId = ID_RE.test(entry.telegramUserId) ? entry.telegramUserId : "(unprintable)"
  out.peer = entry.peer !== undefined && PEER_RE.test(entry.peer) ? entry.peer : "(unknown)"
  return JSON.stringify(out)
}

export interface PhoneConnectAudit {
  record(entry: PhoneConnectAuditEntry): void
}

/** Writes through `sink`; a sink that throws never breaks the access it records. Default sink: stderr, like the other access logs. */
export function createPhoneConnectAudit(opts: { sink?: PhoneConnectAuditSink; now?: () => number } = {}): PhoneConnectAudit {
  const sink = opts.sink ?? ((line: string) => console.error(`phone-connect: ${line}`))
  const now = opts.now ?? Date.now
  return {
    record(entry) {
      try {
        sink(auditLine(entry, now()))
      } catch {
        // The audit is never a reason to refuse or to leak: a failing sink is dropped.
      }
    },
  }
}

/** A sink that appends lines to a file made for the owner alone (0600, a regular file, no symbolic link). */
export function fileAuditSink(path: string): PhoneConnectAuditSink {
  return line => {
    const fd = openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) return
      appendFileSync(fd, `${line}\n`)
    } finally {
      closeSync(fd)
    }
  }
}
