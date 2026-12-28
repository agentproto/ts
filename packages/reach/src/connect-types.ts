/**
 * The internal connection contract (`connect/v1`): how a messaging kind
 * reaches the daemon's connect workflow. A descriptor owns every wire shape
 * of its provider (verification, private-chat binding, update intake and the
 * test card) and returns only normalized events and fixed error codes. A
 * secret (proof) is passed in and never returned, logged or put in an error.
 *
 * The contract is internal to the host and its descriptors; it is versioned
 * so a descriptor and a host can refuse a mismatched pair.
 */

export const CONNECT_CONTRACT_VERSION = "connect/v1" as const

export const CONNECT_ERROR_CODES = [
  "unknown_kind",
  "proof_refused",
  "webhook_active",
  "poll_conflict",
  "network_error",
  "bind_locked",
  "expired",
  "secret_unreadable",
  "secret_write_failed",
  "storage_unsupported",
  "plaintext_storage_required",
  "storage_changed",
  "storage_cleanup_pending",
  "store_locked",
  "store_failed",
  "send_failed",
  "already_connected",
  "not_found",
  "daemon_restarted",
  "cancelled",
  "internal_error",
] as const

export type ConnectErrorCode = (typeof CONNECT_ERROR_CODES)[number]

/** What verification established about the proof's owner. */
export interface ConnectIdentity {
  /** Stable verified bot/account id at the provider (dedupe key). */
  botId: string
  username?: string
  name?: string
}

export type ConnectVerifyResult =
  | { ok: true; identity: ConnectIdentity }
  | { ok: false; error: ConnectErrorCode; retryable?: boolean }

/** One inbound private message, normalized. */
export interface ConnectMessageEvent {
  kind: "message"
  chatId: string
  chatType: "private" | "group" | "other"
  senderId: string
  text: string
  /** ISO timestamp reported by the provider, when it has one. */
  sentAt?: string
}

/** One inbound button press, normalized. */
export interface ConnectCallbackEvent {
  kind: "callback"
  callbackId: string
  chatId: string
  chatType: "private" | "group" | "other"
  senderId: string
  /** Message id of the card the button belongs to (required for a click). */
  messageId: string
  data: string
}

export interface ConnectIgnoredEvent {
  kind: "ignored"
}

export type ConnectEvent = ConnectMessageEvent | ConnectCallbackEvent | ConnectIgnoredEvent

/** One provider update with the cursor to persist after handling it. */
export interface ConnectUpdate {
  /** Provider update id, used for idempotency. */
  updateId: string
  /** Cursor that acknowledges this update and asks for the next one. */
  nextCursor: string
  event: ConnectEvent
}

export interface ConnectPollRequest {
  proof: string
  /** Last persisted cursor. Absent: start at a fresh queue boundary. */
  cursor?: string
  timeoutMs: number
  signal?: AbortSignal
}

export type ConnectPollResult =
  | {
      ok: true
      updates: ConnectUpdate[]
      /** Fresh queue boundary observed when `cursor` was absent. */
      cursor?: string
    }
  | { ok: false; error: ConnectErrorCode; retryable?: boolean }

export interface ConnectTestCardRequest {
  proof: string
  chatId: string
  /** Active test id the card's callback carries. */
  testId: string
  signal?: AbortSignal
}

export type ConnectTestCardResult =
  | { ok: true; messageId: string }
  | { ok: false; error: ConnectErrorCode; retryable?: boolean }

export interface ConnectTestAnswer {
  testId: string
  answer: string
}

/** Binding hook: which inbound events may present the pairing code. */
export interface ConnectBindingHooks {
  /** True only for a message in a private bot conversation. */
  eligibleMessage(event: ConnectEvent): boolean
}

/** The test card hooks: send the card, parse its callback, acknowledge it. */
export interface ConnectTestCardHooks {
  send(request: ConnectTestCardRequest): Promise<ConnectTestCardResult>
  parseCallback(data: string): ConnectTestAnswer | undefined
  acknowledge(request: { proof: string; callbackId: string; text: string; signal?: AbortSignal }): Promise<void>
}

/** One connection kind's provider implementation. */
export interface ConnectDescriptor {
  contract: typeof CONNECT_CONTRACT_VERSION
  kind: string
  /** Human prompt for the secret entered at a masked terminal prompt. */
  proofPrompt: string
  /** Verify the proof and check preconditions before any polling starts. */
  verify(proof: string, ctx?: { signal?: AbortSignal }): Promise<ConnectVerifyResult>
  binding: ConnectBindingHooks
  /** Update intake: one poll call; cursor absent starts a fresh boundary. */
  poll(request: ConnectPollRequest): Promise<ConnectPollResult>
  testCard: ConnectTestCardHooks
}
