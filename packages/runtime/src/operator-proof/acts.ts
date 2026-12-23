/** The reserved acts: what a call without operator proof may be refused. Leaf module. */

export type ReservedAct =
  | "approval_card_decision" // 1: decide an approval from a card
  | "permission_answer" // 3: answer a permission request
  | "operator_launch" // 5: start a session as/for an operator, or without protection
  | "config_write" // 6: change configuration
  | "session_drive" // 7: kill or steer another session
  | "host_exec_and_auth" // 10: run commands, change auth profiles, open the host
  | "unclassified" // a tool or route that is neither a reserved act nor a known read

export const RESERVED_ACT_IDS: readonly ReservedAct[] = [
  "approval_card_decision",
  "permission_answer",
  "operator_launch",
  "config_write",
  "session_drive",
  "host_exec_and_auth",
  "unclassified",
]

/** The acts the setting `defaults.identity.anonymousOperator` can refuse: every reserved act but `unclassified`. */
export const REFUSABLE_ACT_IDS: readonly ReservedAct[] = RESERVED_ACT_IDS.filter(a => a !== "unclassified")
