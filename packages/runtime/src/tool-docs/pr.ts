import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `command-tools.ts` (`pr_open` registration), `git/open.ts` (scope,
 * workspace resolution, outcome), `tool-profiles.ts` (profile).
 */
export const prToolDoc = defineToolFamilyDoc({
  family: "pr",
  title: "Open a pull request for a sandbox session",
  summary:
    "Open the pull request for the work branch a sandbox session pushed, using the host's `gh`, with a provenance footer crediting the authoring sessions.",
  whenToUse: [
    "A sandbox session finished and pushed its work branch, and a pull request must be opened for it.",
    "An orchestrator relays a box's request for a PR, and the footer must credit the box's session, not the orchestrator.",
  ],
  workflow: [
    "Make sure the session's work branch is pushed (the sandbox delivery does it).",
    "Call `pr_open` with the authoring session ref, a `title` and a `body`.",
    "Read `opened`, `url` and `number`; the review and merge flow of the repo takes over from there.",
  ],
  cliCommands: [],
  seeAlso: ["ap-git-hygiene", "ap-review"],
  tools: {
    pr_open: {
      effect: "external",
      examples: [
        {
          label: "Open the PR for a sandbox session's pushed branch",
          args: {
            sessionId: "sess_0196a1b2",
            title: "Fix the retry loop in the sync worker",
            body: "Retries now back off; adds a regression test.",
          },
          outcome: "Returns `{ opened: true, url, number, sessionId, stamped }`.",
        },
      ],
      returns: "`opened`, `url`, `number`, `stamped` (the provenance footer was written); on refusal `opened: false` with `reason` or `error`.",
      pitfalls: [
        "It targets an `agent-cli` session with a sandbox work branch; any other session returns `opened: false`.",
        "A calling session may open a PR only for itself or a session it spawned; the operator is not scoped.",
        "`gh` must be in the target workspace's `.agentproto/allowed-commands.json`, and its `args` constraints must allow `gh pr create` and the footer's `gh pr view`, `gh pr edit` and checkpoint `gh api` read.",
        "It opens the PR only: it never merges it and never enables auto-merge.",
      ],
      humanGate: {
        when: "when `gh` is not allowlisted for the target workspace",
        action:
          "The human adds `gh` to that workspace's `.agentproto/allowed-commands.json` under `commands`.",
      },
    },
  },
})
