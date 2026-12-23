/** The request moved to another responder (doubt, silence, a power that ended): only that responder is announced. */
export interface ApprovalResponderEvent {
  type: "approval:responder"
  approvalId: string
  /** The step now current; past the last step when no responder is left (the owner answers until the request expires). */
  step: number
  ts: string
}
