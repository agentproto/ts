/**
 * Fields only the daemon writes on a request. A tool or a route facing a
 * caller declares them in its schema so they arrive (a schema that does not
 * name a field drops it silently) and refuses any that is present, so that
 * nothing a caller sends is ignored without a word.
 */

import { ApprovalError } from "../types.js"

export const DAEMON_ONLY_REQUEST_FIELDS = [
  "operationId",
  "subjects",
  "voluntary",
  "policyRuleId",
  "policyRuleIds",
  "control",
  "reason",
  "resumption",
  "applied",
  "reopened",
] as const

/** The request kind of the share relay: its card is shown as the daemon's own words, so only the daemon opens it. */
export const MCP_INPUT_REQUIRED_KIND = "mcp-input-required"

/** Kinds no caller may ask for. */
const DAEMON_ONLY_KINDS: readonly unknown[] = [MCP_INPUT_REQUIRED_KIND]

/** The first daemon-only field or kind the caller supplied, or `undefined`. */
export function daemonOnlyFieldSupplied(fields: Readonly<Record<string, unknown>>): string | undefined {
  if (DAEMON_ONLY_KINDS.includes(fields.kind)) return `kind "${String(fields.kind)}"`
  return DAEMON_ONLY_REQUEST_FIELDS.find(name => Object.hasOwn(fields, name) && fields[name] !== undefined)
}

/** Throws `field_not_allowed` naming the field. */
export function refuseDaemonOnlyFields(fields: Readonly<Record<string, unknown>>): void {
  const name = daemonOnlyFieldSupplied(fields)
  if (name !== undefined) {
    throw new ApprovalError("field_not_allowed", `${name} is written by the daemon; remove it from the request`)
  }
}

/** `personal` may be asked for, never waived: only `true` or absent passes. */
export function personalFromCaller(value: unknown): true | undefined {
  if (value === undefined || value === true) return value
  throw new ApprovalError("field_not_allowed", "personal can only be asked for (true); an agent cannot waive it")
}
