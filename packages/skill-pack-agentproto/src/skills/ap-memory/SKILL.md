---
name: ap-memory
description: "Read and write the daemon's durable memory (AIP-72): memory_search, memory_list, memory_read, memory_write, memory_supersede, memory_archive, memory_dismiss. Trigger when asked to remember or recall a fact, preference or correction across sessions, check what is already remembered before writing, replace or retire an outdated memory item, or review and clear pending memory proposals."
---

# ap-memory

## MCP profile

Only `memory_search` and `memory_write` are on the `core` profile. `memory_list`,
`memory_read`, `memory_recall`, `memory_supersede`, `memory_archive` and `memory_dismiss` exist
only on the `full` profile: in a session narrowed to `core`, `orchestrator`,
`apps` or `admin` they are not in `tools/list`, so a call fails before reaching
the daemon. On `core` you can find a hit and propose, but you cannot read the
whole item, so work from the `snippet`.

## Who may do what

- **Anyone proposes.** `memory_write` defaults to `mode: "propose"`: it stores a
  pending proposal that is **not in force**. `memory_search` does not find it
  and no `id` exists yet.
- **Only the operator or a supervisor commits.** `mode: "commit"`,
  `memory_supersede`, `memory_archive` and `memory_dismiss` need a caller with
  no session id (the operator) or a session whose recorded spawn role is at
  least supervisor. A worker session, a session with no recorded role or a
  pack-carried role gets `commit_not_allowed`; it proposes instead.
- **Owner recall items** (`recall` with `evidence.trust: owner`) are changed
  only by the operator calling directly, never by a session or a scheduled,
  workflow or app call. That is not authentication. Call `memory_recall` with
  the moment and its text to see the ones that apply.
- **Opt-out.** A session whose agent sets `memory.enabled: false` writes nothing,
  not even a proposal (`memory_disabled`); it can still read.
- This is a write policy on the local daemon, not an authentication boundary.
- Every call is scoped to the calling session's node scope: an item outside it
  reads as absent.

## Tools

<!-- tools:memory -->

## Task: remember something without duplicating

1. `memory_search` with a few distinctive words. If a hit already says it, stop.
2. If a hit says something close but outdated, do not write a second item:
   `memory_read` it (keep the `revision`) and either change it (commit, with
   `ifRevision`) or supersede it. Two active items cannot share a `slug`.
3. Otherwise `memory_write` with an item: `schema: "memory/v1"`, a kebab-case
   `slug`, a `kind` (`user`, `feedback`, `project` or `reference`), a `title`,
   `updated_at`, and a short `body`. For `feedback`, give the rule first, then a
   `Why:` line. One claim per item.
4. Report the `proposalId` you got back and say it is pending: it is not
   remembered until an operator or supervisor commits it.

## Task: review and commit pending proposals (operator or supervisor)

1. `memory_list` with `proposals: true` and `full: true` to read the bodies.
2. For each: `memory_search` the topic first, so a commit does not duplicate an
   item in force.
3. **Human gesture, or supervisor authority:** the commit is the decision.
   Call `memory_write` with `mode: "commit"`, `fromProposal` set to the
   `proposalId`, and the item (edit it if needed). A worker session cannot do
   this; ask the operator or the supervisor session.
4. A proposal that will not be accepted: `memory_dismiss` it. Nothing in force
   is touched.

## Task: replace or retire an item

- A newer fact replaces an older one: `memory_supersede` with the old `id`, its
  `ifRevision` and the new item (no `id`, or a different one). Prefer this to
  editing the old item in place, so the history stays readable.
- A fact that is simply no longer true: `memory_archive`.
- Both leave the old item readable by `id`; nothing is deleted.

## Gotchas

- `ifRevision` comes from `memory_read` (or a previous write). A stale or missing
  one on a change is a `conflict` error carrying `actualRevision`: read again
  rather than retrying blind.
- Items are validated strictly: unknown fields and empty strings are refused,
  `polarity` is only for `feedback`, and the error names the `field`.
- Errors come back as structured `{ error, message }` results, not exceptions:
  read `error` (`commit_not_allowed`, `conflict`, `slug_taken`, `validation`,
  `invalid_transition`, `not_found`, `caller_refused`).
- `memory_search` returns in-force items only. Use `memory_list` with `status`
  to see superseded or archived ones.
- Never store a secret, a token or a credential in a memory body.

## Pointers

- agentproto: daemon overview and MCP profiles.
- ap-tasks: work items that are not durable knowledge.
- ap-read-output: reading a session's real transcript.
