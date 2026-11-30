---
name: ap-review
description: "Run a repo's REVIEW.md review through the agentproto daemon, follow it to a verdict, find a recorded attestation and link it to its GitHub PR: review_run/status/cancel/ledger/export/pr. Trigger when asked to gate or review a branch with REVIEW.md, check whether a range was already reviewed, read a pass/block/incomplete verdict, export an attestation for CI, or see which PR a review belongs to."
---

# ap-review

## MCP profile: full only

The six `review_*` tools exist only on the daemon's `full` MCP profile. In a
session narrowed to `core`, `orchestrator`, `apps` or `admin` they are not in
`tools/list` at all. If a review tool is "missing", check the profile of the
connection that is asking.

A review runs the checks that the repo's own `REVIEW.md` declares: command
lanes run as `sh -c` subprocesses and agent lanes as child reviewer sessions.
Only run it on a repo whose `REVIEW.md` you trust.

## Tools

<!-- tools:review -->

## Task: launch a review and read its verdict

1. Call `review_run` with `cwd` and `wait: false`. It returns `runId` at once;
   the default `wait: true` blocks until the whole review ends.
2. Poll `review_status` with the `runId` (the CLI polls the same way). While
   `status` is `running` you only get the lanes settled so far.
3. When `status` is `done`, read `verdict` first: `pass`, `block` or
   `incomplete`. Then read `attestation.lanes`: each lane has a `status`
   (`pass`, `fail`, `skipped`, `timeout`) and, for a failed agent lane, its
   `findings`.
4. `block` means a blocking lane failed: fix the findings. `incomplete` means a
   lane timed out or could not run: it is not a rejection and not a pass; fix
   the cause (a reviewer preset, a timeout) and run again with `nocache: true`
   if you need every lane to run fresh.
5. `status: "failed"` carries an `error` (bad `REVIEW.md`, unresolvable range)
   and no verdict. `status: "cancelled"` also has none.

To stop a run, call `review_cancel`: it records nothing in the ledger.

## Task: find an attestation and link it to its PR

1. `review_ledger` with `cwd` (add `binding` or `range`) lists attestations
   newest first. Take the row's `runId`. For a review still in flight, add
   `includeRunning: true`.
2. `review_export` with that `runId` writes the full attestation as JSON. Give
   it an `outPath`, or let the manifest's `verdict.exportDir` decide. This is
   the file `agentproto review verify` checks in CI.
3. `review_pr` with the `runId` follows the review to its GitHub pull request
   through the daemon host's `gh`, records the link, and returns the PR's
   state, reviews and checks. Without a `runId`, pass `prUrl` or `cwd`.
4. If you already know the PR when you start a review, pass `pr` to
   `review_run` and the link is recorded from the start.

## From the shell

`agentproto review run --binding local --supersede` is the same run through the
daemon. `agentproto review verify` and `review init` have no MCP tool.

## Gotchas

- `ledger` rows and `review_pr` carry the attestation only as a summary; only
  `review_run`, `review_status` and `review_export` return or write the full
  attestation.
- `review_pr` reports failures as `ok: false` with an `error.code`, not as an
  error result. Without `gh` on the daemon's PATH, or with a remote that is not
  github.com, it cannot follow anything.
- A ledger verdict is cached by repo, manifest, binding and range. A second
  `review_run` over the same range returns `cached: true` and runs nothing,
  unless the tree is dirty or `nocache` is set.
- `supersede: true` cancels in-flight reviews of an older head on the same line
  of work, and nothing of theirs is recorded. Sibling branches are left alone.
  A gate that re-runs on every push should set it.
- `review_ledger`: `limit` is 1 to 500 (default 50). `subtree` only applies
  with `requesterSessionId`.
- A run's status lives in daemon memory; after a restart, `review_status` only
  knows runs that reached the ledger.
- Never invent a `rangeSha`: take it from a ledger row.

## Pointers

- agentproto: daemon overview and MCP profiles.
- ap-workflows: the generic workflow engine a review compiles to.
- `docs/cli/verbs/review.md`: the CLI verb, exit codes, `REVIEW.md` bindings.
