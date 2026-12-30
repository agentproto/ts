/** The reserved acts: what a call without operator proof may be refused. Leaf module. */

export type ReservedAct =
  | "approval_card_decision" // 1: decide an approval from a card
  | "permission_answer" // 3: answer a permission request
  | "device_pairing" // confirm a pending daemon pairing
  | "operator_launch" // 5: start a session as/for an operator, or without protection
  | "config_write" // 6: change configuration
  | "session_drive" // 7: kill or steer another session
  | "host_exec_and_auth" // 10: run commands, change auth profiles, open the host
  | "unclassified" // a tool or route that is neither a reserved act nor a known read
  | "local_read" // a known read: a read-only tool, a GET/HEAD route that returns state, an MCP resource

export const RESERVED_ACT_IDS: readonly ReservedAct[] = [
  "approval_card_decision",
  "permission_answer",
  "device_pairing",
  "operator_launch",
  "config_write",
  "session_drive",
  "host_exec_and_auth",
  "unclassified",
  "local_read",
]

/**
 * The acts refused to a caller without proof when the setting is absent.
 * An explicit value replaces this list.
 */
export const DEFAULT_REFUSED_ACTS: readonly ReservedAct[] = ["approval_card_decision", "permission_answer", "device_pairing"]

/** The acts the setting `defaults.identity.anonymousOperator` can refuse: every act, `unclassified` and `local_read` included. */
export const REFUSABLE_ACT_IDS: readonly ReservedAct[] = RESERVED_ACT_IDS
