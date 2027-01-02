// Entry-based handle for the agentproto-run lane smoke test. `kind: "agent"`
// only reaches the compiler via an entry module (compile-workflow.ts) — it is
// not a declarative WORKFLOW.md-frontmatter kind — so this mirrors the
// with-entry fixture pattern: a literal object, no build step required.
const READ_ONLY_REVIEW = [
  "Review the last commit of this repository. Read only: do not edit, commit, push, post anything or call an external service.",
  "1. Run `git show --stat HEAD`, then read the full diff of each source file it changes.",
  "2. Open each changed source file and the code that calls the changed functions.",
  "3. Report the correctness problems you can prove, each with its file and line, or say there is none.",
  "End with one line: VERDICT: approve, or VERDICT: request_changes.",
].join("\n")

export default {
  name: "Agentproto lane smoke test",
  id: "agentproto-lane-smoke",
  description: "One-step smoke test proving the agentproto-run composite action can boot a daemon, drive a WORKFLOW.md over MCP, and get a real agent reply back.",
  version: "0.1.0",
  inputs: {
    adapter: { type: "string", description: "Harness to spawn.", default: "claude-code" },
    readOnlyReview: {
      type: "boolean",
      description: "Read the last commit and report on it, instead of a one-word reply. Nothing is written or posted.",
      default: false,
    },
  },
  outputs: {},
  steps: [
    {
      id: "reply-ok",
      kind: "agent",
      adapter: (b) => b?.input?.adapter || "claude-code",
      prompt: (b) => (b?.input?.readOnlyReview === true ? READ_ONLY_REVIEW : "Reply with exactly the word OK and nothing else. Do not use any tools."),
    },
  ],
}
