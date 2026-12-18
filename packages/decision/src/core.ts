/**
 * `@agentproto/decision/core`: the browser-safe half. No `node:` import, no
 * `gray-matter`; only `zod` (a bare specifier, so a page needs a bundler or a
 * compiled form). Checked by an esbuild `platform: "browser"` bundle test.
 */

export { digestOf, fnv1aHasher, stableStringify } from "./digest.js"
export type { Hasher } from "./digest.js"
export { evaluateWhen, getAtPath, parseWhen, whenSchema } from "./when.js"
export type { DecisionWhen, WhenParse } from "./when.js"
export { optionKeys } from "./judge.js"
export type {
  AbstainReason,
  Calibration,
  ChoiceQuestion,
  Cost,
  Exposure,
  Judge,
  JudgeAnswer,
  RuleMatch,
  RulesPackIdentity,
  JudgeContext,
  JudgeKind,
  OrdinalQuestion,
  Probabilities,
  Question,
  QuestionForm,
} from "./judge.js"
export { pickChoice, pickOrdinal, pickProbability, validateDistribution } from "./pick.js"
export type { Pick } from "./pick.js"
export { createRulesJudge } from "./rules-judge.js"
export type { JudgeRule, RulesJudge } from "./rules-judge.js"
export { runDecision } from "./ladder.js"
export type {
  ChoiceResult,
  Decision,
  DecisionSpec,
  FloorRule,
  Rung,
  RungTrace,
  RunDecisionDeps,
} from "./ladder.js"
export {
  DECISION_RECORD_SCHEMA,
  createMemorySink,
  forcedRecordReason,
  recordDecision,
  toRecordLine,
} from "./record.js"
export type { DecisionRecordLine, DecisionSink, RecordOptions, RecordReason, RecordSampling } from "./record.js"
export { JEV_DEFAULT_MODEL, JEV_DEFAULT_URL, createJevJudge } from "./jev-judge.js"
export type { JevJudgeOptions } from "./jev-judge.js"
export { createCircuitBreaker } from "./health.js"
export type { CircuitBreaker, CircuitState } from "./health.js"
