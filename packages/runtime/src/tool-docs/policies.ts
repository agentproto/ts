import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `orchestration-tools.ts` (`policy_*`, `gateInputSchema`),
 * `docs/cli/verbs/policy.md` (CLI), `tool-profiles.ts` (profile).
 */
export const policiesToolDoc = defineToolFamilyDoc({
  family: "policies",
  title: "Completion policies and gates",
  summary:
    "Attach a gate to a session's turn end (shell command, judge agent or cost budget), then emit, retry or commit on the result.",
  whenToUse: [
    "Check a child's work automatically when its turn ends, and nudge it to retry when the check fails.",
    "Wait for several sessions to finish before one gate runs (fan-in).",
    "Commit a session's files on green, after a human approves.",
  ],
  workflow: [
    "Call `policy_attach` with `sessionId` (or `sessionIds`), an optional `gate`, and `then`; keep the `policyId`.",
    "Wait for `policy:passed` or `policy:failed` on the event bus (`session_events_poll`), or read `policy_status`.",
    "For `then: commit` with the default `requireHumanAck`, a human decides with `policy_ack` once status is awaiting-ack. Both `policy_ack` and attaching with `requireHumanAck: false` take the owner's proof: an agent session is refused.",
    "Use `policy_list` to find policies by session and `policy_cancel` to stop one.",
  ],
  cliCommands: [
    {
      verb: "policy",
      command: "agentproto policy attach --session <id> --wait -- pnpm test",
      note: "Same attach with a shell gate; `policy wait|status|ack|ls|cancel` mirror the other tools.",
    },
  ],
  seeAlso: ["agent", "tasks", "ap-policies"],
  tools: {
    policy_attach: {
      effect: "external",
      examples: [
        {
          label: "Shell gate with retry nudges",
          args: {
            sessionId: "sess_0196a1b2",
            gate: { command: "pnpm", args: ["test"], cwd: "/path/to/repo", timeoutMs: 300000 },
            then: "emit",
            onFail: { nudge: "Tests failed with exit {code}. Fix them.", maxRetries: 3 },
          },
          outcome: "Returns `{ policyId, status }` at once. At each turn end the gate runs; exit 0 emits `policy:passed`.",
        },
        {
          label: "Judge agent as the gate",
          args: {
            sessionId: "sess_0196a1b2",
            gate: { judge: { harness: "claude-code", prompt: "PASS only if every acceptance criterion in TASK.md is met." } },
            then: "emit",
          },
          outcome: "A short-lived judge agent reads the work; its VERDICT decides pass or fail.",
        },
        {
          label: "Fan-in: one gate after three executors finish",
          args: { sessionIds: ["sess_0196a1b2", "sess_0196c3d4", "sess_0196e5f6"], gate: { command: "pnpm", args: ["build"] }, then: "emit" },
          outcome: "The gate runs once, after every listed session has finished its turn or exited.",
        },
        {
          label: "Commit on green, parked for a human ack",
          args: {
            sessionId: "sess_0196a1b2",
            gate: { command: "pnpm", args: ["test"] },
            then: "commit",
            commit: { paths: ["src/retry.ts", "src/retry.test.ts"], message: "fix: bound the retry loop" },
          },
          outcome: "On green the policy parks in awaiting-ack and emits `policy:commit-ready`; nothing is committed until `policy_ack`.",
        },
      ],
      returns: "`policyId` and `status`; `warnings` for a deprecated judge field.",
      pitfalls: [
        "A shell `gate.command` must be an allowlisted command basename; the default timeout is 60000 ms (judge: 120000 ms).",
        "Without `onFail` a failed gate blocks at once; with it the session is re-prompted up to `maxRetries` times (default 2, max 10) and must still be running.",
        "A gate absent means the policy passes immediately at turn end.",
        "`then: commit` stages only the literal `commit.paths` (never `-A`, never a glob), never pushes, and is refused from a child orchestrator scope.",
        "Not available to a session of an app.",
      ],
    },
    policy_status: {
      effect: "read",
      examples: [
        {
          label: "Read one policy",
          args: { policyId: "pol_0196c3d4" },
          outcome: "Returns the state: `status`, retries, gate output, `nextPolicyId`, and `awaitingQuestions` when a watched session is blocked on input.",
        },
      ],
      returns: "The full policy state; `awaitingQuestions` tells \"still running\" from \"waiting for an answer\".",
      pitfalls: ["An unknown id, or one outside a scoped caller's subtree, is `policy not found`."],
    },
    policy_list: {
      effect: "read",
      examples: [
        {
          label: "Which policies watch this session",
          args: { sessionId: "sess_0196a1b2" },
          outcome: "Compact rows (`policyId`, `status`, `retries`, `commitSha`, `nextPolicyId`, `error`).",
        },
      ],
      returns: "Rows and `nextCursor`; gate stdout, judge verdicts and the commit plan need `full: true`.",
    },
    policy_cancel: {
      effect: "write",
      examples: [
        {
          label: "Stop a watching policy",
          args: { policyId: "pol_0196c3d4" },
          outcome: "Returns `{ policyId, status }` with status `cancelled`.",
        },
      ],
      returns: "`policyId` and the status after the call.",
      pitfalls: ["It is a no-op on a policy that is already done or blocked."],
    },
    policy_ack: {
      effect: "external",
      examples: [
        {
          label: "Approve the prepared commit",
          args: { policyId: "pol_0196c3d4", approve: true },
          outcome: "Runs `git add -- <paths>` and `git commit` on the host, emits `policy:committed` with the sha, then the policy is done.",
        },
        {
          label: "Reject it",
          args: { policyId: "pol_0196c3d4", approve: false },
          outcome: "Cancels the policy; nothing is committed.",
        },
      ],
      returns: "The policy's `status`, `sha` (once committed) and `error` after the ack.",
      humanGate: {
        when: "a `then: commit` policy has `commit.requireHumanAck` true (the default)",
        action: "A human reviews the prepared commit and approves it (`agentproto policy ack <policyId> --approve`, on the daemon's machine, or a paired device) or rejects it. An agent session cannot: it reports that the commit is waiting.",
      },
      pitfalls: ["It is a no-op on any policy not parked in awaiting-ack.", "Not available to a session of an app."],
    },
  },
})
