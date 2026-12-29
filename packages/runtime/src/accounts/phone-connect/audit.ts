/**
 * The audit of the phone connection access: time, action, service, result, Telegram account id and the verified network address. Nothing else.
 * A line never carries a code, an official link, a secret, a Telegram proof, a page key or a raw output: every field is a fixed word, digits,
 * or an address, and anything that does not fit is dropped (a field) or printed as a fixed word (a value), never echoed.
 *
 * This file imports nothing from the gate, the address or the listener.
 */

import type { Stats } from "node:fs"
import { appendFileSync, closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, renameSync } from "node:fs"
import { dirname, join } from "node:path"

import { agentprotoHome } from "../../agentproto-home.js"

export const AUDIT_ACTIONS = ["exchange", "check", "revoke", "close", "allow", "start", "input", "cancel", "state"] as const
export type AuditAction = (typeof AUDIT_ACTIONS)[number]

/** Fixed words for a refusal; the only free-looking field of a line. */
export const AUDIT_REASONS = [
  "switch_off", "not_owner", "bad_proof", "stale_proof", "future_proof", "group_chat", "proof_bound_elsewhere",
  "opening_closed", "bad_instance", "key_unknown_or_expired", "proof_before_opening", "expired", "access_withdrawn", "table_full",
  "internal_error", "revoked", "rate_limited", "invalid_input", "invalid_setting", "write_lost",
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

/** The default audit file under the runtime home. The CLI and the daemon share it. */
export const phoneConnectAuditPath = (): string => join(agentprotoHome(), "phone-connect", "audit.log")

/** Largest the audit file grows before it is set aside (one `.1` copy is kept, the older one is dropped). */
export const AUDIT_MAX_BYTES = 1024 * 1024

/**
 * A sink that appends lines to a file for the owner alone: a regular file, no symbolic link, opened without blocking (a FIFO planted there
 * is not waited on), owned by the caller, and tightened to 0600 when an older file was wider. Past `maxBytes` the file is set aside as
 * `<path>.1` and a new one starts.
 */
export function fileAuditSink(path: string, opts: { maxBytes?: number; /** Test seam: runs between the set-aside and the reopen. Only code sets it. */ afterRename?: () => void } = {}): PhoneConnectAuditSink {
  const maxBytes = opts.maxBytes ?? AUDIT_MAX_BYTES
  const open = (): number => openSync(path, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  return line => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    // A regular file, ours, and 0600: checked on the file as opened, and again on the new one after a rotation.
    const usable = (descriptor: number): Stats | undefined => {
      const st = fstatSync(descriptor)
      if (!st.isFile() || (process.getuid && st.uid !== process.getuid())) return undefined
      if ((st.mode & 0o077) !== 0) fchmodSync(descriptor, 0o600)
      return st
    }
    let fd = open()
    try {
      let stat = usable(fd)
      if (stat === undefined) return
      if (stat.size + Buffer.byteLength(line) + 1 > maxBytes && stat.size > 0) {
        // The descriptor is closed once, here: when the rename fails there is none left to close below, and the old file is left as it is.
        const old = fd
        fd = -1
        closeSync(old)
        renameSync(path, `${path}.1`)
        opts.afterRename?.()
        fd = open()
        if (usable(fd) === undefined) return
      }
      appendFileSync(fd, `${line}\n`)
    } finally {
      if (fd >= 0) closeSync(fd)
    }
  }
}
