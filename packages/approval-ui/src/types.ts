/**
 * What the components read. The shapes are what the daemon already serves:
 * `GET /approvals` answers `{ approvals: [record + view] }`, where `view` is the
 * type, origin, control, reason and state the daemon derived. This package
 * never derives them again: a value it does not know is shown as it is.
 */

/** Where a request comes from. `verified` is true only when the daemon derived it. */
export interface ApprovalSourceView {
  /** `app`, `imported`, `harness`, `workflow`, `host`, `operator`, or a type this package has not seen. */
  type: string
  id: string
  verified: boolean
}

/**
 * Who opened the request, as the daemon recorded it. `operator` is the launch
 * operator of the requesting session only when the daemon proved it; an operator
 * a sender merely named is never put here.
 */
export type ApprovalRequester =
  | { kind: "session"; sessionId: string; agentId?: string; operator?: string }
  | { kind: "operator" }
  /** A page of one app holding one browser key (a device grant): never the operator, never a session. `deviceShort` is for display only. */
  | { kind: "appDevice"; appId: string; deviceShort: string }
  /** The daemon named a requester this page does not know: it is shown as such, and the page offers no Approve. */
  | { kind: "unrecognised" }

/** One request, as the components need it. Every fact is optional: an absent one reads `unknown`. */
export interface ApprovalItem {
  id: string
  title: string
  /** The daemon's derived type. Any string: a future category is shown as it is. */
  category?: string
  /** The kind the request was opened with, as the daemon stored it (`rules_change` for a change to the rules). Any string. */
  kind?: string
  categoryVerified: boolean
  /** The derived state. Any string. The only thing the controls read: a record without a view has no known state, so no decision button. */
  state?: string
  control?: string
  reason?: string
  source?: ApprovalSourceView
  target?: string
  /** Who asked. Absent reads `unknown`. */
  requester?: ApprovalRequester
  /** The session the request was asked for, as the sender named it (not an identity). */
  forSession?: string
  /** The preview as the daemon wrote it (`summary`, `sections`, `links`). Read by {@link describePreview}. */
  preview?: unknown
  requestedAt?: string
  expiresAt?: string
  /** The app the request names, when the daemon said so. */
  appId?: string
  /** Set (any text; the daemon writes `app_isolated`) when the daemon listed the request but left its content out for this reader: the title, preview and requester are not here, and the page says to open it in the app. */
  withheld?: string
}

export type ApprovalDecision = "approve" | "deny"

/** Longest reason a refusal carries: the same bound as the other reasons the daemon records. */
export const DENY_REASON_MAX = 500

/** Third argument of `onDecide`. Present only for a refusal that came with a reason. */
export interface DecideOptions {
  /** Why the person refused: one clean line, never empty, at most {@link DENY_REASON_MAX} characters. */
  reason?: string
}

/**
 * How one decision attempt ended. The app maps its own transport to this once;
 * a thrown error or a rejected promise reads as `retry`.
 */
export type DecideResult =
  | { ok: true }
  | { ok: false; reason: "forbidden" | "not-found" | "elsewhere" | "retry" }

/** An extra action the app provides (for example a rule). No action, no button. */
export interface ApprovalExtraAction {
  id: string
  label: string
  run: (approval: ApprovalItem) => void | Promise<void>
}

/** The filters of the list: origin first, then category. Both optional. */
export interface ApprovalFilter {
  /**
   * `type` alone, or `type:id`: only a verified origin matches. Or {@link ORIGIN_UNVERIFIED}
   * (`"::unverified"`): only the requests without a verified origin. Any other value keeps
   * the unverified requests on the list.
   */
  origin?: string
  category?: string
}
