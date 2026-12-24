import type { ApprovalReachOption } from "./types.js"

function isJsonRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** `reach` on `POST /approvals`: absent, `false`, or `{ urgency }`. This is
 *  producer code, so `urgency: "now"` is accepted here (and only here). */
export function parseReach(value: unknown): { ok: true; reach?: ApprovalReachOption } | { ok: false } {
  if (value === undefined) return { ok: true }
  if (value === false) return { ok: true, reach: false }
  if (
    isJsonRecord(value) &&
    Object.keys(value).every(k => k === "urgency") &&
    (value.urgency === "now" || value.urgency === "normal" || value.urgency === "digest")
  ) {
    return { ok: true, reach: { urgency: value.urgency } }
  }
  return { ok: false }
}
