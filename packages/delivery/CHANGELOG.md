# @agentproto/delivery

## 0.3.4

### Patch Changes

- baca6ef: Stream the action-decision report over the journal files instead of reading them synchronously, and bound `delivery-ledger.jsonl` with a single rotated generation so long-lived daemons do not block the event loop or grow the ledger without limit.

## 0.3.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.3.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.3.1

### Patch Changes

- 5b792bc: Covers the packages the PR's own changesets (`remove-private-names.md`, `voice-kit-turn-settings.md`) miss. Private product and repository names were scrubbed from comments, docs, changelogs, fixtures and tests in these packages; no runtime behavior changes (changelog/docs/test-only edits, plus the catalog-sync ledger key noted in the review).

## 0.3.0

### Minor Changes

- bf69bc9: Add the `delivery.apply.types` switch so a classified level can drive delivery (wake/fyi/drop; an applied level 3 is delivered as a wake and never downgraded or dropped) per event type, shadow by default, for both session follows and sentinels.
- 3f92da0: Record a shadow `grant` verdict (`allow`, `deny`, `unknown` or `error`) on every delivery ledger line. The check observes publish and wake capabilities but never changes delivery; a throwing or slow decision leaves delivery untouched and is recorded as `error`.

## 0.2.0

### Minor Changes

- c62b5de: Add per-target batching to the delivery kernel. A sentinel target can set
  `batchMs`; a burst of envelopes for the same session inside that window is
  delivered as one message, so the session starts one turn instead of one per
  envelope. The ledger still records one line per envelope and target, and the
  sentinel triage level / rule for each event is unchanged. The sentinel default
  is `batchMs: 0`, which keeps the existing one-delivery-per-envelope behaviour.
- 898175f: Move GitHub delivery knowledge out of the kernel: sentinel triage now runs
  through the delivery classifier registry, GitHub verdicts, the explicit triage
  table from #2444, coalesce keys and repeat keys live in
  `@agentproto/delivery-github`, and the runtime daemon registers that module
  next to `createSentinelRuntime`. The kernel drops `ClassifyContext.facts` and
  `Classifier.repeatKey`; `SentinelEvent` now extends the delivery `Envelope`.
  GitHub failures carry no repeat key, so a repeated failure on the same head
  still wakes.

  Decision changes from main, for a first non-terminal event:

  | Event type                             | Verdict                         | main | this branch |
  | -------------------------------------- | ------------------------------- | ---- | ----------- |
  | `github.check_suite.completed`         | `success`, `neutral`, `skipped` | wake | fyi         |
  | `github.workflow_run.completed`        | `success`, `neutral`, `skipped` | wake | fyi         |
  | `github.pull_request_review.submitted` | `approved`, `commented`         | wake | fyi         |
  | `github.issue_comment.created`         | bot actor                       | wake | fyi         |
  | `github.pull_request.synchronize`      | none                            | wake | fyi         |

  No other decision changes. Failure-class verdicts remain wake. Normalized
  `github.pull_request.closed` events remain wake because they are terminal, so
  the terminal rule wins before the closed rows in the table.

## 0.1.0

### Minor Changes

- 7f9ea8b: New `@agentproto/delivery` package: the pure core of the delivery kernel (`Envelope`, `Level`, `levelToTier`, `computeLevel`, `createClassifierRegistry`, `RecentKeys`), with no I/O and no producer knowledge. `@agentproto/sentinel` now takes `RecentKeys` from it and re-exports it unchanged.
- cbbbee8: Add the append-only delivery ledger schema and writer, and make the sentinel record into it.

  - `@agentproto/delivery`: pure `LedgerLine` / `LedgerProducer` / `LedgerOutcome` types in the root entry, plus an opt-in `@agentproto/delivery/ledger-writer` subpath that appends one JSON line per delivery decision. The writer never throws and creates its parent directory with mode `0600`; the root entry stays I/O free.
  - `@agentproto/sentinel`: each delivered sentinel event appends one ledger line after the outcome is known (`delivered`, `queued`, `inbox`, `retargeted`, `parked`, `dropped`, or `duplicate`), carrying the triage `level`, `rule`, `repeatKey` and the message id. `sentinel-triage.jsonl` is no longer written; existing files are left in place. Delivery behaviour is unchanged.
