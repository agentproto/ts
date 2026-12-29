/**
 * In-process event bus for the runtime gateway. Anything the daemon
 * does that an external observer might want to watch (heartbeat fired,
 * conversation turn appended, boot completed, …) flows through here.
 *
 * The HTTP server's `/events` SSE stream subscribes to it and forwards
 * each event as a `data: <json>\n\n` frame. Tests and embedded usage
 * subscribe directly via `events.on()`.
 */

import { EventEmitter } from "node:events"
import type { AccountLoginProblem, AccountStatus, AccountUntilBasis } from "@agentproto/accounts"

export interface BootEvent {
  type: "boot"
  at: string
  workspace: string
  registered: readonly string[]
}

export interface HeartbeatFiredEvent {
  type: "heartbeat-fired"
  at: string
  agent: string
  conversationId: string
  prompt: string
  reply: string
  durationMs: number
}

export interface HeartbeatErrorEvent {
  type: "heartbeat-error"
  at: string
  agent?: string
  error: string
}

export interface ConvTurnEvent {
  type: "conv-turn-appended"
  at: string
  conversationId: string
  role: "user" | "assistant"
  contentPreview: string
}

/**
 * One log line from a supervised tunnel provider (cloudflared today).
 * Surfaced verbatim so users can debug "why didn't my remote URL come
 * up" by tailing /events.
 */
export interface RemoteLogEvent {
  type: "remote-log"
  at: string
  line: string
}

/**
 * Fired once per successful `config_set` / `PATCH /config` write to
 * `~/.agentproto/config.json` (config-tools.ts). Never carries a secret
 * key's value — only the dotted path(s) touched and whether the change
 * takes effect immediately or needs a restart.
 */
export interface ConfigChangedEvent {
  type: "config:changed"
  at: string
  keys: string[]
  applied: "hot" | "restart-required"
}

/**
 * Session and approval frames forwarded from the internal session event bus
 * (`sessions/runtime-event-bridge.ts`), so a `/events` client can react to
 * changes instead of re-reading the lists. Frames carry ids and the changed
 * state only; the full row is one `GET /sessions/:id` away.
 */
export interface SessionCreatedEvent {
  type: "session.created"
  at: string
  sessionId: string
  parentSessionId?: string
  label?: string
}

/** `busy` flips true when a prompt starts a turn and false when the turn ends. */
export interface SessionStateEvent {
  type: "session.state"
  at: string
  sessionId: string
  busy: boolean
  awaitingInput?: boolean
}

export interface SessionEndedEvent {
  type: "session.ended"
  at: string
  sessionId: string
  status: "exited" | "killed" | "error"
  exitCode?: number
  reason?: string
}

/** Only the list fields that changed on the row; apply to the held row. For
 *  `title`, `label` and `slug`, `null` means the field was cleared. An empty
 *  or unknown patch means the client reads
 *  `GET /sessions/:id?fields=<its fields>`. */
export interface SessionRowPatch {
  title?: string | null
  label?: string | null
  slug?: string | null
  renamedByUser?: boolean
  pinned?: boolean
  awaitingInput?: boolean
}

export interface SessionUpdatedEvent {
  type: "session.updated"
  at: string
  sessionId: string
  patch: SessionRowPatch
}

/** `ids` is the requested order; pinned sessions not listed keep their
 *  relative order after the listed ones. Re-read `GET /sessions` for the full
 *  pinned order. */
export interface SessionReorderedEvent {
  type: "session.reordered"
  at: string
  ids: string[]
}

export interface ApprovalRequestedEvent {
  type: "approval.requested"
  at: string
  approvalId: string
  kind: string
  taskId?: string
}

/** `outcome` is the human decision, or `expired` / `cancelled` when the
 *  request left the pending state without one. */
export interface ApprovalResolvedEvent {
  type: "approval.resolved"
  at: string
  approvalId: string
  outcome: "approved" | "denied" | "expired" | "cancelled"
  taskId?: string
}

/** Carries no request text or tool input: read `GET /permissions?sessionId=`
 *  once on this frame for the full pending row. */
export interface PermissionRequestedEvent {
  type: "permission.requested"
  at: string
  permissionId: string
  sessionId: string
  /** The title shown to a person; not an identity. */
  toolName?: string
  /** The tool's own name, when the harness established it. */
  resolvedToolName?: string
  /** Declared by the request, not proved: never a basis for an approval. */
  declaredToolName?: string
}

export interface PermissionResolvedEvent {
  type: "permission.resolved"
  at: string
  permissionId: string
  sessionId: string
  decision: "approve" | "deny" | "cancelled"
}

/**
 * An account changed state (`accounts/account-state.ts`): its login ended or
 * came back, its quota is spent or returned. Sent once per change, never for
 * the states found at boot; `account_health_list` gives them, and the reason.
 */
export interface AccountStateEvent {
  type: "account.state"
  at: string
  profileRef: string
  previous: AccountStatus
  status: AccountStatus
  /** With `login_required`. */
  loginProblem?: AccountLoginProblem
  loginExpiresAt?: string
  /** With `exhausted`: when it returns, and where that figure comes from. */
  until?: string
  untilBasis?: AccountUntilBasis
}

export type RuntimeEvent =
  | BootEvent
  | HeartbeatFiredEvent
  | HeartbeatErrorEvent
  | ConvTurnEvent
  | RemoteLogEvent
  | ConfigChangedEvent
  | SessionCreatedEvent
  | SessionStateEvent
  | SessionEndedEvent
  | SessionUpdatedEvent
  | SessionReorderedEvent
  | ApprovalRequestedEvent
  | ApprovalResolvedEvent
  | PermissionRequestedEvent
  | PermissionResolvedEvent
  | AccountStateEvent

export interface RuntimeEvents {
  on<E extends RuntimeEvent["type"]>(
    type: E,
    handler: (ev: Extract<RuntimeEvent, { type: E }>) => void,
  ): () => void
  onAny(handler: (ev: RuntimeEvent) => void): () => void
  emit(ev: RuntimeEvent): void
}

export function createRuntimeEvents(): RuntimeEvents {
  const ee = new EventEmitter()
  ee.setMaxListeners(50)

  return {
    on(type, handler) {
      const wrapped = (ev: RuntimeEvent) => {
        if (ev.type === type) handler(ev as Extract<RuntimeEvent, { type: typeof type }>)
      }
      ee.on("event", wrapped)
      return () => ee.off("event", wrapped)
    },
    onAny(handler) {
      ee.on("event", handler)
      return () => ee.off("event", handler)
    },
    emit(ev) {
      ee.emit("event", ev)
    },
  }
}
