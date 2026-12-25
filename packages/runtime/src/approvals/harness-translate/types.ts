/**
 * The translation of the rules computed for one agent into the lines a harness applies by itself. Pure data: nothing here is
 * written anywhere yet. Every line is an `ask`: an `ask` that is too wide costs one question to the daemon, which decides; a native
 * `allow` or `deny` that is too wide would contradict the rules without the daemon seeing it.
 */

import type { AgentIdentity, RulesInput } from "../rules/types.js"

/** One line of the harness's own permission settings, in the harness's syntax (`Bash(git push *)`, `mcp__srv__tool`, `mcp__*`, `*`). Always an `ask`. */
export interface NativeLine {
  tool: string
  spec?: string
  text: string
  verdict: "ask"
  /** The rule this line comes from, as shown next to the approval requests: `<layer>:<pattern>`. */
  ruleId: string
  /** The tool patterns of the rules this line stands for (`*` every tool, `name`, `prefix*`): what the rules speak about, whatever the spelling of the line. */
  speaks?: string[]
  /** What the written rule said: a `deny` is asked here, and the daemon refuses it with its reason and the exception it admits; a `notify` is asked here, and the daemon writes its notice and answers yes. */
  from: "ask" | "deny" | "notify"
}

export type UntranslatableReason =
  | "harness_form_unverified"
  | "pattern_not_understood"
  | "field_pattern"
  | "category_pattern"
  | "glob_not_expressible"
  | "star_fallback"
  | "unsealed_or_unreadable"
  | "agent_not_identified"
  | "launcher_not_identified"
  | "daemon_door"
  | "config_unreadable"
  | "inline_config_not_json"
  | "key_not_verified"
  | "kept_by_operator_deny"
  | "layer_deny_covered"
  | "config_order_unknown"
  | "builtin_agents_unknown"
  | "builtin_agent_overridden"
  | "ask_not_applied"
  | "notify_not_applied"
  | "deny_not_applied"

export interface Untranslatable {
  ruleId: string
  pattern: string
  reason: UntranslatableReason
  /**
   * The rule only applies if the harness asks the question: no line can make it ask (a category, a harness whose form is not verified) or the
   * session cannot hold a request. The session fiche must show it, never hide it. `false`: either nothing is needed, or `coveredBy` asks instead.
   */
  onlyIfAsked: boolean
  /** The rule is a `notify`: when the harness does not ask, the call goes through with no notice. */
  notify?: true
  /** The `ask` line that stands in for the rule (wider than it): the question reaches the daemon, which decides. */
  coveredBy?: string
}

export interface Translation {
  entries: NativeLine[]
  untranslatable: Untranslatable[]
  /**
   * Some rule for this agent and harness may make the daemon ask or refuse: the session must send its permission requests to the daemon,
   * or the client would answer yes alone.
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
