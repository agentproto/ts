/**
 * Public cli subpath for the generic decision primitive: `decide` and
 * `parseDecisionPolicy` with their types, re-exported from
 * `@agentproto/decision` (bundled into this package) so a consumer that
 * already depends on `@agentproto/cli` needs no extra package for them.
 */

export {
  decide,
  parseDecisionPolicy,
  type DecideDeps,
  type DecideOptions,
  type DecisionOutcome,
  type DecisionPolicy,
  type DecisionPolicyParse,
} from "@agentproto/decision"
