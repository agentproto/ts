import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `decision-tools.ts` (`decision_decide`), `decision-workflow-tools.ts`
 * (the seven stage tools), `workflows/decision-route/` (the shipped workflow and
 * its example DECISION.md).
 */
export const decisionToolDoc = defineToolFamilyDoc({
  family: "decision",
  title: "Decision router: closed-set choices from a DECISION.md policy",
  summary:
    "Resolve one closed choice from a policy plus evidence (rules, one classifier call, conservative default), or run it as the staged review-routing workflow.",
  whenToUse: [
    "Pick one of a few declared choices from evidence, with rules that a classifier cannot downgrade.",
    "Route a code change to the right review binding (light, standard or deep) with a recorded trace.",
  ],
  workflow: [
    "One decision: `decision_decide` with the policy text and an evidence object. It never mutates anything.",
    "Staged routing: run the `decision-route` workflow, or call the stages in order, each fed with the previous result: `decision_collect_evidence`, `decision_stage_rules`, `decision_stage_classify`, `decision_stage_escalate`, `decision_select_review`, `decision_run_review`, `decision_validate_verdict`.",
    "Read `approved` only from `decision_validate_verdict`; every other state (shadow, timeout, provider-unavailable, incomplete) is not an approval.",
  ],
  cliCommands: [],
  seeAlso: ["review", "workflows"],
  tools: {
    decision_decide: {
      effect: "read",
      examples: [
        {
          label: "Decide from a policy and evidence",
          args: {
            policy: "---\nschema: 1\nname: review-router\nversion: 1\nchoices: [light, standard, deep]\ndefault: deep\n...\n---\n",
            evidence: { changeTypes: ["docs-only"], riskCategories: [] },
          },
          outcome: "Returns `{ choice, source, matchedRules, status, ... }`. Here a docs-only rule would settle it with zero model calls.",
        },
      ],
      returns: "`choice`, `source` (rule, rule-floor, classifier, escalation or default), `status` (`decided` or `fallback`), `matchedRules`, `probabilities`, `confidence`, hashes.",
      pitfalls: [
        "A malformed policy comes back as `{ ok: false, errors }`, not as a tool error; a failed classification gives `status: \"fallback\"` with the policy's default.",
        "`fallback` is a safe answer, not a trusted one, and is never cached.",
        "Paths, code and messages are removed from the evidence before the classifier unless the policy's evidence section allows them. No harness escalation runs here.",
        "The classifier needs a Jev API key; without one the call degrades to the default.",
      ],
    },
    decision_collect_evidence: {
      effect: "read",
      examples: [
        {
          label: "Evidence for a git range",
          args: { cwd: "/path/to/repo", policyPath: "DECISION.md", base: "origin/main", head: "HEAD" },
          outcome: "Returns `{ ok, policy, evidence, range, complete, withheld, notes, trace }`: counts, change types and risk categories, never code.",
        },
        {
          label: "Consumer-built evidence",
          args: { cwd: "/path/to/repo", policy: "<DECISION.md text>", supplied: { changeTypes: ["docs-only"] } },
          outcome: "Same export policy applied to the evidence you supply.",
        },
      ],
      returns: "`evidence` and `policy` to pass to the next stages; `complete: false` means classifier scores will not be trusted.",
      pitfalls: [
        "Pass `policy` or `policyPath`; neither is `{ ok: false }`. Stage failures are data, never MCP errors.",
        "Paths appear only if the policy's evidence section allows them; secrets are scrubbed.",
      ],
    },
    decision_stage_rules: {
      effect: "read",
      examples: [
        {
          label: "Apply the rules, no model call",
          args: { policy: "<DECISION.md text>", evidence: { riskCategories: ["security"] } },
          outcome: "Returns `{ ok, settled, decision, trace }`; `settled: true` when a rule decided.",
        },
      ],
      returns: "`settled`, `decision`; pass `decision` along as `rules`.",
    },
    decision_stage_classify: {
      effect: "external",
      examples: [
        {
          label: "Classify an unresolved case",
          args: { policy: "<DECISION.md text>", evidence: { changeTypes: ["code"] }, rules: { ok: true, settled: false } },
          outcome: "Returns `{ ok, settled, decision, trace }`; skipped (no model call) when the rules settled it, the policy disables the classifier or the profile disables Jev.",
        },
      ],
      returns: "`settled`, `decision`; pass the whole result along as `classify`.",
      pitfalls: [
        "One call, no retries. Low confidence is not a human request: it flows to escalation.",
        "It sends the bounded evidence to the Jev API when the profile allows it.",
      ],
    },
    decision_stage_escalate: {
      effect: "external",
      examples: [
        {
          label: "Escalate a still-unresolved case under the free profile",
          args: {
            policy: "<DECISION.md text>",
            profile: "local-free",
            evidence: { changeTypes: ["code"] },
            classify: { ok: true, settled: false },
            rules: { ok: true, settled: false },
          },
          outcome: "Returns `{ ok, settled, decision, escalation, trace }`; no session is spawned when already settled.",
        },
      ],
      returns: "`settled`, `decision`, `escalation` (status, wait, `toolControls`).",
      pitfalls: [
        "At most one harness session, spawned read-only with no MCP servers. The harness's own built-in tools stay available: `toolControls` reports what is configured versus enforced.",
        "The profile validates the adapter and model before any spawn; an unknown identity fails closed, and placement (a sandbox) grants no entitlement.",
        "If the escalation session asks for human input, nobody answers it here: the result is `wait: \"human-input-required\"` and the policy default applies, so there is no human gate to wait on.",
        "`profile` is `local-free` (default) or `remote-sonnet`; `profileOptions` narrows targets and budgets but cannot change the entitlement. `profileOptions.escalation.adapter` is a deprecated alias of `harness`.",
      ],
    },
    decision_select_review: {
      effect: "read",
      examples: [
        {
          label: "Map the choice to a review binding",
          args: { policy: "<DECISION.md text>", escalate: { ok: true, settled: true }, cwd: "/path/to/repo" },
          outcome: "Returns `{ ok, ready, state, choice, binding, targets, trace }`.",
        },
      ],
      returns: "`binding` and `targets`; pass the whole result along as `select`.",
      pitfalls: [
        "Default bindings: skip and light map to `light`, standard to `local`, deep to `deep`; `freeBindings` overrides under a free-only profile (deep becomes `deep-free`).",
        "Every reviewer, fallback and recovery preset of the binding is preflighted against the profile; one non-entitled target refuses the whole selection and nothing is substituted.",
      ],
    },
    decision_run_review: {
      effect: "external",
      examples: [
        {
          label: "Shadow run (default): report only",
          args: { policy: "<DECISION.md text>", select: { ok: true, ready: true, binding: "local" }, cwd: "/path/to/repo" },
          outcome: "Returns `{ ok, mode: \"shadow\", ... }` saying which binding would run; no review lane is spawned.",
        },
        {
          label: "Enforce",
          args: { policy: "<DECISION.md text>", select: { ok: true, ready: true, binding: "local" }, cwd: "/path/to/repo", mode: "enforce" },
          outcome: "Starts the review with a profile deadline and returns `review` ({ runId, status, verdict, lanes, durationMs }).",
        },
      ],
      returns: "`state`, `review.verdict`; pass the whole result along as `review`.",
      pitfalls: [
        "Only `mode: \"enforce\"` starts anything; the review is cancelled on the deadline or on abort.",
        "`nocache: true` skips a cached review result.",
        "Not available to a session of an app.",
      ],
    },
    decision_validate_verdict: {
      effect: "read",
      examples: [
        {
          label: "Fold everything into one report",
          args: {
            policy: "<DECISION.md text>",
            escalate: { ok: true, settled: true },
            select: { ok: true, binding: "local" },
            review: { ok: true, mode: "enforce", state: "done" },
          },
          outcome: "Returns `{ ok, approved, state, reason, verdict, choice, binding, violations, trace }`.",
        },
      ],
      returns: "`approved` and `state`.",
      pitfalls: [
        "`approved` is true only for a real passing verdict from lanes that stayed inside the profile. completed, provider-unavailable, human-input-required, incomplete, timeout, cancelled, refused, failed and shadow are separate states, never approvals.",
        "A blocking finding stops the flow: no other model is asked to approve it.",
      ],
    },
  },
})
