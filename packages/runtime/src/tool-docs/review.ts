import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `review/tools.ts` (every tool claim), `review/runner.ts` (run
 * lifecycle, dedupe, supersede), `review/loop.ts` (the `loop` option),
 * `review/compose.ts` (what a lane may reuse), `review/pr.ts` (`gh` lookups),
 * `tool-profiles.ts` (profile), `docs/cli/verbs/review.md` (CLI).
 */
export const reviewToolDoc = defineToolFamilyDoc({
  family: "review",
  title: "Review runs, attestations and PR follow-up",
  summary:
    "Run a repo's REVIEW.md over a git range, follow the run to a verdict, find the recorded attestation and link it to its GitHub PR.",
  whenToUse: [
    "Gate a branch with the checks and reviewer lanes its REVIEW.md declares, and read the pass, block or incomplete verdict.",
    "Find an earlier attestation for a repo, range or requesting session, or export one as a standalone JSON file for CI.",
    "Link a recorded review to its GitHub pull request and read the PR's state, reviews and checks.",
    "Let the daemon run a bounded review and correction loop with the session that wrote the change (`review_run` with `loop`).",
  ],
  workflow: [
    "Call `review_run` with `cwd` and `wait: false`: it returns `runId` at once instead of blocking for the whole review.",
    "Poll `review_status` with that `runId` until `status` leaves `running`; read `verdict` first, then `attestation.lanes` for the reason.",
    "To find a finished review later, call `review_ledger` (filter by `cwd`, `range`, `binding`) and take its `runId`, or `repoRemote` + `rangeSha`.",
    "Call `review_export` to write the attestation to a file, or `review_pr` with the `runId` to link it to its PR and snapshot the PR's state.",
    "For a `loop`, pass as `workerSessionId` a running local agent session you may `agent_prompt`, working in this checkout: one loop per author and per checkout, and that right is checked again before each send.",
  ],
  cliCommands: [
    {
      verb: "review",
      command: "agentproto review run --binding local --supersede",
      note: "Same `review_run` through the daemon (it starts with `wait: false` and polls). Exit code `0` is pass, `1` block, `2` incomplete, `3` could not run.",
    },
    {
      verb: "review",
      command: "agentproto review verify --if-exported",
      note: "Checks an exported attestation against the checkout in CI. It has no MCP tool.",
    },
  ],
  seeAlso: ["ap-review", "ap-workflows"],
  tools: {
    review_run: {
      effect: "external",
      examples: [
        {
          label: "Start a review without blocking and poll it later",
          args: { cwd: "/path/to/repo", binding: "local", wait: false },
          outcome:
            "Returns `{ runId, status: \"running\" }` at once. Poll `review_status` with the `runId`.",
        },
        {
          label: "Block until the verdict, for a gate that re-runs on every push",
          args: { cwd: "/path/to/repo", binding: "ci", supersede: true },
          outcome:
            "Returns the run view when done: `{ runId, status, verdict, attestation, ledgerPath, cached? }`. `status: \"failed\"` comes back as an error result.",
        },
        {
          label: "Re-run fresh over an explicit range, recording the PR",
          args: {
            cwd: "/path/to/repo",
            base: "origin/main",
            head: "HEAD",
            nocache: true,
            pr: {
              provider: "github",
              repo: "owner/name",
              number: 42,
              url: "https://github.com/owner/name/pull/42",
            },
          },
          outcome:
            "Ignores a cached ledger verdict and runs every lane again; the PR is recorded in the attestation and as the ledger entry's PR link.",
        },
        {
          label: "Loop with the author session, at most three reviews",
          args: { cwd: "/path/to/repo", binding: "local", wait: false, loop: { maxRounds: 3, workerSessionId: "sess_example" } },
          outcome:
            "Returns `{ runId: \"review-loop-…\", status: \"running\" }`. Poll `review_status` with it: `loop.phase` is `reviewing` or `waiting_author`, `loop.rounds` lists each round's `runId`, `verdict` and `headSha`. Each round is an ordinary review with its own attestation. Only `block` sends findings, bounded and labelled as review output, not as instructions from the owner. The author then has 60 minutes from the send to add commits on the same branch before its turn ends: uncommitted changes are not a new head, and an amend, rebase or reset stops the loop.",
        },
        {
          label: "Loop with more rounds, under rules fixed by the first one",
          args: { cwd: "/path/to/repo", binding: "local", wait: false, loop: { maxRounds: 5, workerSessionId: "sess_example" } },
          outcome:
            "The first round fixes the manifest, binding, rubric and pack digests: a later round under other rules stops with `review_changed`, whatever its verdict. The scripts command lanes run are not fixed, since they are part of the reviewed range.",
        },
      ],
      returns:
        "With `wait: false`: `runId` and `status`. Otherwise `verdict` (`pass`, `block` or `incomplete`), `attestation`, `cached`, `signingError`, `supersededBy`. " +
        "A request for the same repo, binding and head as a run still in flight joins that run, so `runId` may belong to an earlier caller. " +
        "`incomplete` means a lane timed out or could not run: never a pass and not a rejection, so fix the cause and re-run. " +
        "A signing failure never fails the review: the attestation is written unsigned and `signingError` says why. " +
        "With `loop` (which requires `wait: false`): `runId` (the loop id) and `status`; `review_status` then gives `status` (`running`, `done` or `cancelled`), `verdict` once ended, `loop` (`phase`, `rounds`, `stopReason`, `detail`, `approvalId`, `cardError`) and the last `attestation`.",
      pitfalls: [
        "A cached verdict is served only when the working tree is clean; a dirty checkout always runs, and a `loop` `pass` counts only if HEAD is still the reviewed commit with no uncommitted change to a tracked file.",
        "`loop`: every round reads the whole range from the base the first round fixed: nothing composes onto an earlier pass, and `head` and `compose: true` are refused.",
        "`loop` stops on `pass`, or with `stopReason` `max_rounds`, `incomplete`, `round_failed`, `superseded`, `author_gone`, `author_timeout`, `author_turn_failed`, `head_unchanged`, `history_rewritten`, `checkout_changed`, `review_changed`, `head_moved`, `dirty_checkout`, `access_revoked`, `internal_error` or `cancelled`.",
        "`loop`: the author session and the sessions it launched cannot `review_cancel` a loop they did not start.",
        "Not available to a session of an app.",
      ],
      aip: [62],
    },
    review_status: {
      effect: "read",
      examples: [
        {
          label: "Poll a run started with `wait: false`",
          args: { runId: "review-0196a1b2-c3d4-7000-8000-000000000001" },
          outcome:
            "While running: `{ runId, status: \"running\", lanes }` with the lanes settled so far. Once done: also `verdict` and the full `attestation`.",
        },
      ],
      returns:
        "`status` (`running`, `done`, `failed` or `cancelled`), `verdict` once done, `error` when failed, `supersededBy` when a newer head cancelled it.",
      pitfalls: [
        "An unknown `runId` is an error result. A run that finished before a daemon restart is answered from the ledger as `done`, with only its attestation and lanes.",
        "A `failed` or `cancelled` run has no `verdict`; do not read its absence as a pass.",
        "A cancelled or superseded run writes no verdict and no attestation, and its status is lost when the daemon restarts.",
        "For a loop, `status: \"done\"` means it ended, not that it passed: read `loop.stopReason`. Loop state is lost on a daemon restart: the loop id then answers with an error, no inbox request is opened for it, and a queued message may still reach the author. The rounds stay in `review_ledger`.",
        "Every loop stop except `pass` and `cancelled` opens one inbox request for the owner, never answerable by a delegate. Answering only acknowledges it: approving merges nothing, restarts nothing and does not turn the verdict into a pass.",
      ],
    },
    review_cancel: {
      effect: "write",
      examples: [
        {
          label: "Cancel a running review",
          args: { runId: "review-0196a1b2-c3d4-7000-8000-000000000001" },
          outcome:
            "Returns `{ runId, cancelled, status }`. `cancelled: false` when the run is not running (already settled, or unknown).",
        },
      ],
      returns: "`cancelled` (true only if the run was still running) and the run's `status` after the call, or `not_found`.",
      pitfalls: [
        "The run ends `cancelled` and writes no verdict to the ledger; nothing records that the range was reviewed.",
        "A loop id, or the id of a round of a running loop, cancels the whole loop and opens no inbox request. The author session, every session launched from it (directly or not) and a caller whose launch chain cannot be read in full are refused, unless that caller started the loop. Findings still queued are withdrawn; an author turn already running is left alone and the author session is never killed. Rounds already finished keep their attestations.",
        "A loop id this daemon does not hold (after a restart, for instance) is an error result, as for `review_status`, not `not_found`.",
      ],
    },
    review_ledger: {
      effect: "read",
      examples: [
        {
          label: "List the reviews of a checkout, newest first",
          args: { cwd: "/path/to/repo", binding: "local", limit: 20 },
          outcome:
            "Returns `{ total, attestations }`; each row has `runId`, `verdict`, `headSha`, `rangeSha`, `signed`, `lanes` and, when known, `pr` and `prState`.",
        },
        {
          label: "Find the review of one range, and any still running",
          args: { cwd: "/path/to/repo", range: "origin/main..HEAD", includeRunning: true },
          outcome:
            "Running rows (`status: \"running\"`) come first, then settled ones for that range.",
        },
        {
          label: "Find the reviews a session and its children asked for",
          args: { requesterSessionId: "sess_example", subtree: true },
          outcome: "Rows whose `requester.sessionId` is that session or any session it transitively spawned.",
        },
      ],
      returns:
        "`attestations[]` rows: `runId` (for `review_status`, `review_export`, `review_pr`), `repoRemote` and `rangeSha` (for `review_export`), `cwd`, `pr`.",
      pitfalls: [
        "A row is compact: for the full attestation call `review_export`.",
        "`includeRunning` lists only runs of this daemon process, and they count against `limit`.",
        "A `range` written with refs needs `cwd` to resolve; otherwise pass two full 40-hex shas or a 64-hex `rangeSha`.",
      ],
      aip: [62],
    },
    review_export: {
      effect: "write",
      examples: [
        {
          label: "Write one run's attestation to a file",
          args: { runId: "review-0196a1b2-c3d4-7000-8000-000000000001", outPath: "reviews/attestation.json", cwd: "/path/to/repo" },
          outcome: "Writes the full attestation as JSON; returns `{ path, runId, verdict }`.",
        },
        {
          label: "Select by repo remote and range, into the manifest's export directory",
          args: { repoRemote: "github.com/owner/name", rangeSha: "0000000000000000000000000000000000000000000000000000000000000000", binding: "ci" },
          outcome:
            "With no `outPath`, writes to `verdict.exportDir` of the manifest as `<reviewId>-<binding>-<12-char head>.json`; an error result when the manifest declares none.",
        },
      ],
      returns: "`path` of the written file, `runId` and `verdict`.",
      pitfalls: [
        "`outPath` is refused on the host's access records and `config.json`.",
        "Pass `runId`, or `repoRemote` together with `rangeSha`; several matches are an error until `binding` or a `runId` narrows them.",
        "A relative `outPath` needs `cwd`, or the reviewed repo root when the ledger knows it; an existing file is overwritten.",
        "A run that has not finished has no attestation to export.",
      ],
    },
    review_pr: {
      effect: "external",
      examples: [
        {
          label: "Link a recorded review to its PR and snapshot the PR",
          args: { runId: "review-0196a1b2-c3d4-7000-8000-000000000001" },
          outcome:
            "Returns `{ ok: true, attestation, pr, linkedVia, status, snapshots }`. `status` holds the PR `state` (`open`, `closed` or `merged`), `reviews` and `checks`.",
        },
        {
          label: "Start from a PR URL",
          args: { prUrl: "https://github.com/owner/name/pull/42" },
          outcome:
            "Picks the entry already linked to that PR, else the one whose head is the PR's head; an error result when neither exists.",
        },
        {
          label: "Start from the checkout's current commit",
          args: { cwd: "/path/to/repo" },
          outcome: "Picks the newest entry of that repo whose head is the checkout's HEAD.",
        },
      ],
      returns:
        "`ok`, `pr` (`repo`, `number`, `url`), `linkedVia` (`annotation`, `attestation`, `prUrl` or `resolved`), `status`, `snapshots`; on failure `error: { code, message }`.",
      pitfalls: [
        "Failures come back as `ok: false` with a code (`gh_unavailable`, `gh_failed`, `unsupported_remote`, `no_pr`), not as an error result: check `ok`.",
        "It uses the daemon host's own `gh` login, and only follows github.com remotes.",
        "Each call appends one snapshot to the ledger entry's annotations, never to the attestation, so the verdict stays immutable.",
        "When several selectors are passed, the order is `runId`, then `rangeSha` or `range`, then `prUrl`, then `cwd`.",
      ],
    },
  },
})
