/**
 * The translation of the rules computed for one agent into the lines a harness applies by itself. Pure data: nothing here is
 * written anywhere yet. Rules the harness cannot apply fully on its own stay with the daemon, and say so (`untranslatable`).
 */

import type { AgentIdentity, RulesInput } from "../rules/types.js"

export type NativeVerdict = "deny" | "ask" | "allow"

/** One line of the harness's own permission settings, in the harness's syntax (`Bash(git push *)`, `mcp__srv__tool`, `mcp__*`, `*`). */
export interface NativeLine {
  tool: string
  spec?: string
  text: string
  verdict: NativeVerdict
  /** The rule this line comes from: `<layer>:<pattern>`. */
  ruleId: string
}

export type UntranslatableReason =
  | "harness_form_unverified"
  | "pattern_not_understood"
  | "field_pattern"
  | "category_pattern"
  | "glob_not_expressible"
  | "star_fallback"
  | "broader_rule_wins"
  | "tool_family"
  | "unproved_allow"
  | "unsealed_or_unreadable"
  | "agent_not_identified"
  | "daemon_door"
  | "overridden"
  | "ask_not_applied"
  | "existing_native_rule_wins"

export interface Untranslatable {
  ruleId: string
  pattern: string
  reason: UntranslatableReason
  /**
   * The rule only applies if the harness asks the question: no line can make it ask (a category, a tool name the harness cannot spell, a harness
   * whose form is not verified). The session fiche must show it, never hide it. `false`: either nothing is needed, or `coveredBy` asks instead.
   */
  onlyIfAsked: boolean
  /** The `ask` line that stands in for the rule (wider than it): the question reaches the daemon, which decides. */
  coveredBy?: string
}

export interface Translation {
  entries: NativeLine[]
  untranslatable: Untranslatable[]
  /**
   * Some rule for this agent and harness may make the daemon ask or refuse and the harness does not apply it entirely by itself: the session
   * must send its permission requests to the daemon, or the client would answer yes alone. Computed from what the daemon would do, not from the lines.
   */
  retainByRules: boolean
}

export interface TranslateInput {
  /** The harness id as it appears in a target (`harness:<harness>/<tool>`). */
  harness: string
  agent: AgentIdentity
  launchers?: AgentIdentity[]
  rules: RulesInput
  /** The seal file is gone while the journal says rules were sealed (the gate then asks the owner). */
  sealMissing?: boolean
}
