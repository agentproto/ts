import { cleanText } from "./text.js"

/**
 * Every visible text, in English, replaceable by one table. A key the app
 * does not give keeps its English text, so a partial table is fine.
 * A daemon value this table has no entry for (a future category, state,
 * control, reason or origin type) is shown as it is, never hidden.
 */

export const DEFAULT_LABELS = {
  // The facts, kept apart on screen.
  "fact.subject": "What",
  "fact.requester": "Asked by",
  "fact.control": "Who can stop it",
  "fact.reason": "Why",
  "fact.state": "State",
  "fact.requested": "Requested",
  "fact.expires": "Expires",
  unknown: "unknown",
  "requester.session": "Session {id}",
  "requester.agent": "agent {id}",
  "requester.operator": "operator {id}",
  "requester.operatorUnknown": "operator not identified",
  "requester.local": "The operator (local request)",
  "requester.appDevice": "A page of the app {app}, browser key {key} (not the operator, not verified as you)",
  "requester.unrecognised": "a kind of requester this page does not know",
  "requester.forSession": "for session {id}, as named by the sender (not verified)",
  "origin.unverified": "Unverified origin",
  "origin.verified": "Verified origin",
  "origin.none": "No origin given",
  "origin.unverifiedNote": "Origin not verified: this request is shown whatever the filters say.",

  // Type (category).
  "category.tool": "Tool call",
  "category.outbound": "Outbound message",
  "category.money": "Money",
  "category.secret": "Keys and access",
  "category.browser": "Browser",
  "category.code": "Code",
  "category.install": "Installation",
  "category.authority": "Permissions",
  "category.data": "Data",
  "category.workflow": "Workflow",
  "category.review": "Review",
  "category.other": "Other",
  "category.unverified": "type not verified",

  // Origin type.
  "source.app": "App",
  "source.imported": "Imported service",
  "source.harness": "Harness",
  "source.workflow": "Workflow",
  "source.host": "Daemon",
  "source.operator": "Operator",

  // Control.
  "control.host": "The daemon runs the call after the answer and can stop it",
  "control.harness": "The harness can stop it",
  "control.service": "The service checks the answer before it acts",
  "control.workflow": "The workflow waits for the answer",
  "control.none": "Nothing checks the answer afterwards",
  "control.unknown": "Not stated",

  // Reason.
  "reason.agent-rule": "A rule for this agent",
  "reason.shared-rule": "A rule shared by every agent",
  "reason.declared-default": "Default declared by the tool",
  "reason.no-rule": "No rule covers this call",
  "reason.exception": "An exception to a rule",
  "reason.agent-request": "The agent asked on its own",
  "reason.service-request": "A service asked",
  "reason.unknown": "Not stated",

  // State.
  "state.pending": "Waiting for an answer",
  "state.granted": "Approved",
  "state.delivered": "Approved, answer delivered",
  "state.resumed": "Approved, work resumed",
  "state.transmitted": "Approved, sent on",
  "state.not_applied": "Approved, not applied",
  "state.consumed": "Used",
  "state.denied": "Denied",
  "state.expired": "Expired",
  "state.cancelled": "Cancelled",
  "state.unknown": "State unknown",

  // Controls and messages.
  "action.approve": "Approve once",
  "action.deny": "Deny",
  "action.view": "View",
  "action.close": "Close",
  "decision.sending": "Sending your answer...",
  "decision.sent": "Your answer was sent.",
  "decision.forbidden": "You cannot decide this request.",
  "decision.notFound": "This request is not available any more.",
  "decision.elsewhere": "This request was already decided elsewhere.",
  "decision.retry": "Could not send your answer. Try again.",
  "decision.group": "Your answer",
  "decision.reasonLabel": "Reason for denying (optional)",
  "decision.reasonHint": "Sent only if you deny. Leave empty to deny without a reason.",

  // Preview.
  "preview.empty": "No details were given.",
  "preview.shortened": "(shortened)",
  "preview.region": "Details from the request",
  "preview.leftOut": "Not shown here: {parts}. Open View for the full page.",
  "preview.leftOutPage": "Not shown on this page: {parts}.",
  "preview.approveOnPage": "Approve is offered on the full page.",
  "preview.unknownRequester": "This page does not know who asked, so it offers no Approve: refuse it, or answer it where it is shown in full.",
  "preview.left.sections": "sections",
  "preview.left.cuts": "shortened texts",
  "preview.left.links": "links",
  "preview.left.files": "files",
  "preview.left.other": "other details",
  "preview.left.malformed": "unreadable content",
  "preview.links": "Links",
  "preview.opensNewTab": "opens in a new tab",

  // List.
  "list.title": "Requests",
  "list.empty": "Nothing is waiting here.",
  "list.filters": "Filters",
  "list.origin": "Origin",
  "list.category": "Type",
  "list.all": "All",
  "list.count": "{count} shown",
  "list.keptVisible": "{count} kept visible because their origin is not verified",
  "list.unverifiedOrigin": "Unverified origin",

  // Page.
} as const

export type LabelKey = keyof typeof DEFAULT_LABELS

/** A table of replacement texts. Partial: a missing key keeps its English text. */
export type Labels = Partial<Record<LabelKey, string>>

/** A label by key, the app's table first. Own keys only, so a hostile key never reads the prototype. */
export function label(labels: Labels | undefined, key: LabelKey): string {
  if (labels !== undefined && Object.hasOwn(labels, key)) {
    const v = labels[key]
    if (typeof v === "string") return v
  }
  return DEFAULT_LABELS[key]
}

/**
 * The label of a daemon value (`category.secret`), or the value itself when
 * neither table knows it. `undefined` and the empty string read `unknown`.
 * The result is cleaned text: a value from outside is never trusted.
 */
export function labelOfValue(
  labels: Labels | undefined,
  group: "category" | "state" | "control" | "reason" | "source",
  value: string | undefined,
): { text: string; known: boolean } {
  if (value === undefined || value.trim() === "") {
    return { text: label(labels, "unknown"), known: false }
  }
  const key = `${group}.${value}`
  if (Object.hasOwn(DEFAULT_LABELS, key)) {
    return { text: label(labels, key as LabelKey), known: true }
  }
  // A future value: shown as it is, once cleaned, unless the app named it itself.
  if (labels !== undefined && Object.hasOwn(labels, key)) {
    const v = (labels as Record<string, unknown>)[key]
    if (typeof v === "string") return { text: v, known: true }
  }
  return { text: cleanText(value, 80), known: false }
}

/** Fill `{count}`-style placeholders; nothing else is interpreted. */
export function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (Object.hasOwn(values, k) ? String(values[k]) : m))
}
