/**
 * The host seams this adapter needs — narrow, structural, defined here so the
 * adapter package depends on nothing but `@agentproto/reach`.
 *
 * Each interface mirrors exactly the shape of the runtime object the daemon
 * passes at wiring time; compatibility is enforced where the wiring happens
 * (the host's real engine, event bus, credential store and permission inbox
 * must be assignable to these, which the host's own type check proves), and
 * the host's integration tests exercise the pair end to end. A seam that
 * drifts fails to compile there, not silently here.
 */

/** The AIP-7 channel this adapter decides as. */
export const APPROVAL_CHANNEL = "telegram"

/** The adapter id under `putAdapterState` and friends. */
export const ADAPTER_ID = "telegram"

/** An approval record, as this adapter reads it (a structural mirror of the
 *  host's `ApprovalRecord` — see the module doc for how drift is caught). */
export interface BridgeApprovalRecord {
  id: string
  kind: string
  title: string
  /** JSON-ready preview, opaque to everyone but whoever renders it. */
  preview: unknown
  status: "pending" | "approved" | "denied" | "expired" | "consumed" | "cancelled"
  /** Id of the replacement request, when a cancel named one. */
  supersedeBy?: string
  /** Human channels allowed to decide this approval. */
  channels: readonly string[]
  requestedAt: string
  expiresAt?: string
  /** Who asked. A spawned session, or the operator. */
  requestedBy: { sessionId: string } | { operator: true } | { appDevice: { appId: string; deviceId: string } }
  taskId?: string
  appId?: string
  decision?: {
    decision: "approved" | "denied"
    channel: string
    decidedAt: string
    actorId?: string
  }
}

/** What a decide carries about the request that made it. */
export interface BridgeDecisionEvidence {
  ipAddress: string
  userAgent: string
  /** The decider's verified user id on this surface. */
  actorId?: string
}

/** The approvals engine, as this adapter uses it: read, decide as the
 *  declared channel, and pin its own open-card state. The engine — not this
 *  adapter — checks that the channel is declared on the approval. */
export interface BridgeApprovalsEngine {
  get(id: string): BridgeApprovalRecord | undefined
  decideByChannel(
    id: string,
    decision: "approve" | "deny",
    channel: string,
    evidence: BridgeDecisionEvidence,
  ): Promise<BridgeApprovalRecord>
  /** Persist this adapter's open state for one approval, so a tap on a card
   *  sent before a restart still decides. Opaque JSON to the engine. */
  putAdapterState(id: string, adapter: string, state: unknown): void
  /** Drop the state once its message is closed, whatever the channel. */
  removeAdapterState(id: string, adapter: string): void
  /** One adapter state, generic file first, legacy file included. */
  getAdapterState(id: string, adapter: string): unknown | undefined
  /** Every persisted open state of one adapter, the restart sweep. */
  listAdapterStates(adapter: string): Array<{ approvalId: string; state: unknown }>
}

/** The approval events this adapter reads: the shapes of the host's
 *  `approval:*` events it acts on, mirrored field for field. The host's
 *  handler is typed as receiving ANY session event (the bus's union stays the
 *  host's); this adapter narrows to these shapes itself. */
export type BridgeApprovalEvent =
  | { type: "approval:requested"; approvalId: string; kind: string; taskId?: string; ts: string }
  | {
      type: "approval:decided"
      approvalId: string
      decision: "approved" | "denied"
      channel: string
      actorId?: string
      taskId?: string
      ts: string
    }
  | { type: "approval:expired"; approvalId: string; taskId?: string; ts: string }
  | { type: "approval:cancelled"; approvalId: string; supersedeBy?: string; taskId?: string; ts: string }

/** The host's event bus, as this adapter subscribes to it: `onAny` delivers
 *  every session event; the handler must accept any of them. */
export interface BridgeApprovalEvents {
  onAny(handler: (ev: { type: string }) => void): () => void
}

/** The bot credential store: the token is read at call time, never kept. */
export interface BridgeTelegramCredsStore {
  read(alias: string): Promise<{ token: string } | null>
}

/** One parked permission, as this adapter renders it. */
export interface BridgePendingPermission {
  id: string
  sessionId: string
  toolName?: string
  text: string
  rawInput?: unknown
}

/** The parked-permission inbox, as this adapter uses it: list and answer. The
 *  inbox stays the source of truth (CLI / `permissions_respond` keep working). */
export interface BridgePermissionRegistry {
  listPendingPermissions(): BridgePendingPermission[]
  respondPermission(
    id: string,
    input: { decision: "approve" | "deny"; optionId?: string; scope?: "once" | "always" },
  ): Promise<{ ok: boolean }>
}

/** The permission events this adapter reads — same mirroring rule as
 *  `BridgeApprovalEvent`. */
export type BridgePermissionEvent =
  | {
      type: "session:permission-request"
      sessionId: string
      permissionId: string
      toolName?: string
      text: string
      label?: string
      ts: string
    }
  | {
      type: "session:permission-resolved"
      sessionId: string
      permissionId: string
      decision: "approve" | "deny" | "cancelled"
      optionId?: string
      label?: string
      ts: string
    }

/** The host's event bus, as this adapter subscribes to it — same contract as
 *  `BridgeApprovalEvents`: the handler accepts any session event. */
export interface BridgePermissionEvents {
  onAny(handler: (ev: { type: string }) => void): () => void
}
