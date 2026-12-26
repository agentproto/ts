/**
 * Stable types of the agent x tool rules (AIP-7 §Rules, §Responders,
 * §Several subjects in one call, §Joint approvals on one step).
 *
 * Everything here is data. The resolution (`resolve.ts`) is a pure function of
 * these values; reading the configuration, the sealed copy and the sessions
 * registry happens outside it.
 */

import type { Condition } from "./conditions.js"

/** A rule verdict. Strictness order: `deny` > `ask` > `notify` > `allow`. `notify` lets the call through and writes a notice (`notices.ts`). */
export type Verdict = "allow" | "notify" | "ask" | "deny"

/** Strictness of each verdict. A record, so that a new verdict does not type-check until it is ranked. */
export const VERDICT_RANK: Readonly<Record<Verdict, number>> = { allow: 0, notify: 1, ask: 2, deny: 3 }

const LETS_THROUGH: Readonly<Record<Verdict, boolean>> = { allow: true, notify: true, ask: false, deny: false }
/** `allow` and `notify`: the call proceeds, nobody answers it. Where `allow` is barred, so is `notify`. */
export const letsThrough = (verdict: Verdict): boolean => LETS_THROUGH[verdict]

/** One responder, or one joint group (`{ all }`), optionally with its own timeout. */
export type ResponderStep =
  | { who: string; timeoutMs?: number }
  | { all: string[]; timeoutMs?: number }

/** The exception of a `deny`: the responders that may admit one, or `"none"` (the door is closed). */
export type ExceptionSpec = ResponderStep[] | "none"

/** A parsed pattern: `tool-part`, then optionally `[field]` / `[field=value]`, then optionally `(glob)`. */
export interface ParsedPattern {
  /** The pattern exactly as written. */
  text: string
  /** `any` is `*` alone, `category` is `category:<v>`, `exact` a target, `prefix` a target prefix ending in `*`. */
  toolKind: "any" | "category" | "exact" | "prefix"
  /** The target, the prefix (without `*`) or the category value. */
  toolValue: string
  /** False for a pattern of a space this reader does not know: kept as written, never applied. */
  understood: boolean
  field?: string
  fieldValue?: string
  glob?: string
  globStar?: boolean
  /** `(T, L, F, G, N)` of AIP-7 §Rules, compared left to right. */
  precision: readonly [number, number, number, number, number]
}

export interface Rule {
  /** An entry of a list: the pattern holds several rules. */
  listed?: true
  /** The condition over host facts: the rule applies only while it holds. */
  when?: Condition
  /** Why the rule was rejected. It never applies; `decision` is then only the floor of a call its pattern matches (`ask`, or `deny` when it says so). */
  rejected?: string
  /** The rule was read from an older `tools.modes` setting, not written as a rule. */
  legacy?: true
  pattern: ParsedPattern
  decision: Verdict
  approver?: ResponderStep[]
  exception?: ExceptionSpec
  timeoutMs?: number
}

export interface Layer {
  /** The layer name used in rule ids: `defaults`, a group name or an agent key. */
  name: string
  kind: "defaults" | "group" | "agent"
  /** Internal key of the layer this one extends (`defaults`, `group:<n>`, `agent:<k>`). */
  extends?: string
  /** The `"*"` verdict of the layer. */
  star?: Verdict
  approver?: ResponderStep[]
  exception?: ExceptionSpec
  rules: Rule[]
}

/** A readable `approvals.rules` block. Keys: `defaults`, `group:<name>`, `agent:<key>`. */
export interface ParsedRules {
  layers: Map<string, Layer>
  /** A rule or a `"*"` of these rules is a `notify`. */
  notify: boolean
  /** The rules that cannot be read, in words. A block that holds one is never saved. */
  rejected: string[]
}

/** What reading one rules block gave. */
export type RulesState =
  | { state: "absent" }
  | { state: "unreadable"; reason: string }
  | { state: "ok"; rules: ParsedRules }

/** Both copies of the rules the resolution looks at (see `source.ts`). */
export interface RulesInput {
  /** The copy a proven human sealed. It decides. */
  sealed: RulesState
  /** The block found in the configuration when it differs from the seal, or when there is no seal. */
  unsealed: RulesState
  /** What loading found, passed through to the resolution (`source.ts`). */
  reports?: RuleReport[]
}

/** The default a tool or action declares. */
export type DeclaredDefault = "auto" | "always" | "on-mutate" | `policy:${string}`

/** A refusal the host already holds (AIP-7 §Rules step 1). Computed by the daemon, never by a caller. */
export interface ExplicitDenial {
  source: "aip38" | "aip42" | "action-gate" | "harness"
  detail?: string
}

/** One target a call touches, with what the host knows about it. */
export interface PolicySubjectInput {
  target: string
  /** The category the daemon computed. */
  category?: string
  /** False when the category is only declared: it never loosens a call. */
  categoryVerified?: boolean
  /** The text a `(glob)` is matched against (for a shell tool, the command line). */
  matchString?: string
  /** Set on the subject of an uncertain reading (`CommandReading.uncertain`): a rule that names a program plays on it when the name appears anywhere in these texts. */
  uncertain?: { raw: string; words: string; nameHidden: boolean }
  /** The match string is a shell command line: compound commands are split. */
  shell?: boolean
  /** The action the tool declares, when it does. */
  action?: string
  /** The approval policies the tool references. */
  policies?: string[]
  declaredDefault?: DeclaredDefault
  /** Whether the call mutates something, for `on-mutate`. Unknown reads as mutating. */
  mutates?: boolean
  explicitDenial?: ExplicitDenial
}

/** The call to resolve: its own target plus the subjects the daemon computed. */
export interface PolicyCall extends PolicySubjectInput {
  /** The top-level input of the call, for `[field]` patterns. */
  input?: Record<string, unknown>
  /**
   * The input cannot be read (an OpenCode `execute` fetch: the address is inside the program). A rule on a field of it may apply, so the call is
   * read as a doubtful one: at least a question, and a `deny` that cannot be read becomes a question, never a refusal.
   */
  inputUnknown?: boolean
  subjects?: PolicySubjectInput[]
}

/** An agent as the daemon attests it. Only an attested operator reference names an agent. */
export interface AgentIdentity {
  /** Canonical operator reference (`operator:<slug>[@...]`). Absent: not identified. */
  operator?: string
  /**
   * The launch named this operator without proving it. The rules written for it still hold the agent back (its own
   * `ask` and `deny`), but its own `allow` (and `notify`, unless stricter) is read as if it were not written: resolution goes on with the rules it
   * extends, the launcher's and the defaults.
   */
  unproved?: true
}

export type PolicyReason =
  | "agent-rule"
  | "shared-rule"
  | "declared-default"
  | "no-rule"
  | "exception"
  | "unknown"

/**
 * Where the winning answer comes from, typed so that no caller parses a rule
 * id. Only `agent-layer` means "a rule written for this very agent".
 */
export type RuleOrigin =
  /** A rule in the layer of the agent itself (its own attested operator key). */
  | { kind: "agent-layer"; layer: string }
  /** A rule in the layer of a launcher, used because the agent's own role has none. */
  | { kind: "launcher-layer"; layer: string }
  /** A rule in a layer the agent's layer extends (a group or another agent layer). */
  | { kind: "extended-layer"; layer: string; layerKind: "group" | "agent" }
  /** A rule of the common `defaults` layer. */
  | { kind: "defaults" }
  /** The `"*"` fallback; `layer` is absent when no layer set it and `ask` applies. */
  | { kind: "star"; layer?: string }
  /** The default the tool or action declares. */
  | { kind: "declared-default" }
  /** An older `tools.modes` setting read as a common rule. */
  | { kind: "legacy-setting" }
  /** An agent the daemon cannot name: the strictest answer over all layers. */
  | { kind: "unidentified" }
  /** Rules that could not be read. */
  | { kind: "unreadable" }
  /** A refusal no rule changes. */
  | { kind: "refusal" }
  /** Nothing written applies (`source: "current-path"`). */
  | { kind: "none" }

/** Which copy of the rules an answer came from. `none`: no rule spoke (a refusal, today's path). */
export type OriginCopy = "sealed" | "unsealed" | "none"

/** An origin and the copy of the rules it came from. */
export type OriginEntry = RuleOrigin & { copy: OriginCopy }

export type PolicySource =
  /** At least one retained answer is sealed: the sealed rules alone already give this verdict. */
  | "sealed"
  /** Every retained answer is an unsealed rule that was stricter for this call, or of the same rank as a sealed answer that was only the implied default. */
  | "unsealed-stricter"
  /** Nothing written applies: the call follows the path it follows today. */
  | "current-path"
  /** A block could not be read: the owner is asked. */
  | "unreadable"
  /** A refusal that no rule changes (explicit denial, unknown space). */
  | "refusal"

export type RuleReportCode =
  /** Rules in the configuration that no proven human sealed (there is no seal). */
  | "unsealed_rules"
  /** The configuration differs from the sealed copy: the seal stays in force. */
  | "unsealed_change"
  | "unsealed_unreadable"
  | "sealed_unreadable"
  | "seal_corrupt"
  /** A rule of a space this reader does not know: kept, not applied. */
  | "rule_not_understood"
  /** A rule that cannot be read: its pattern's calls ask at least. */
  | "rule_rejected"
  /** The configuration could not be read when the call came: the owner is asked, never "no rules". */
  | "config_unreadable"
  /** The seal file is gone while the journal says rules were sealed: the owner is asked. */
  | "seal_missing"
  /** A `notify` of the unsealed copy: nobody proven wrote it, it is not applied. */
  | "unsealed_notify_ignored"
  /** A `notify` whose notice could not be written: the owner is asked. */
  | "notice_unwritable"

export interface RuleReport {
  code: RuleReportCode
  message: string
}

export interface PolicyResolution {
  /** `undefined` only for `source: "current-path"`: the caller keeps its existing path. */
  verdict: Verdict | undefined
  source: PolicySource
  /** A refusal no exception and no layer changes. */
  final: boolean
  /** `unknown_space` or `explicit_denial` when `source` is `refusal`. */
  refusal?: "unknown_space" | "explicit_denial"
  /** Where the answer comes from (the first retained answer). */
  origin: OriginEntry
  /** The origin of every retained answer, each with the copy it came from; for an `allow`, of every subject. */
  origins: OriginEntry[]
  /** The first rule retained, `<layer>:<pattern>`. A written `"*"` is named `<layer>:*` (the same name as a literal `"*"` rule of that layer: the same scope); the implicit `ask` of step 5, with no `"*"` written, has none. For display and for tying an exception to its rule; use `origin` to decide. */
  rule?: string
  /** Every rule retained (all subjects when everything is `allow`). */
  ruleIds: string[]
  reason: PolicyReason
  /** Which of the five steps of AIP-7 §Rules decided. */
  step: 1 | 2 | 3 | 4 | 5 | undefined
  responders: ResponderStep[]
  /** For a `deny`: who may admit an exception, or `"none"`. */
  exception?: ExceptionSpec
  timeoutMs?: number
  /** False when no delegate may answer (an unidentified agent, an unsealed rule). */
  delegable: boolean
  /** The agent could not be named by an attested operator reference. */
  identified: boolean
  /** Every retained answer is the implicit `ask` of step 5: no rule names the call and no `"*"` was written (set by the resolution, whatever the origin says). */
  impliedDefault?: true
  /** Doubt about a compound command: a text pattern could not loosen the result. */
  doubt: boolean
  reports: RuleReport[]
  /** `allow` and `notify` rules of an agent whose operator was not proved, read as if they were not written. The explanation says which and why. */
  ignoredOwnAllow?: string[]
  /** The rule played on this other reading of the command (what a launcher or a way of writing the program set aside), and on no other. `doubtful`: the command could not be split with certainty, so a `deny` was turned into a question. */
  reading?: { text: string; doubtful: boolean; via: string }
}
