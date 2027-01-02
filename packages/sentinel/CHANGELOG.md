# @agentproto/sentinel

## 0.11.0

### Minor Changes

- e34144d: Worktrees can leave as soon as their pull request ends. Set `worktrees.gcOnPrEnd` to `true` (default `false`) and, when a watched PR is merged or closed, the daemon runs `worktree gc` on the worktree of that PR's head branch only. Every gc guard applies (never `salvageDirty`, never a forced removal), plus a 2 h idle floor and an open-file check (`lsof`); any error keeps the worktree, and one retry follows after the idle window. The scheduled sweep stays the catch-all.

  `worktree_gc` and `POST /worktrees/gc` accept `onlyBranches` to restrict a run to the worktrees on those branches. The gc engine also takes `refuseRemoval`, a last veto before a removal, and the sentinel runtime an `onEvent` observer.

  Every daemon gc run (the scheduled sweep included), `agentproto worktree gc` and the session-exit reclaim now keep a worktree an installed app runs from. An `apps.json` that is there but unreadable stops the removal, with the reason.

- 4019fd5: `sentinel_watch` asks the provider whether it can watch before it answers. With `gh` missing or logged out of github.com, `local-gh` now refuses with `provider_not_ready` and says to run `gh auth login`, instead of recording an `active` watch that never delivers. The same holds for a webhook-target `POST /sentinels`.

  The automatic watch on a session's PR is still recorded, but listed `awaiting_login` (with what to run) and turns `active` by itself once `gh` is logged in.

### Patch Changes

- a7a099e: A turn or message received over HTTP or MCP is attributed to the human only on a proven request: an operator or paired-device proof, or a session link obtained with the owner key. A session token attests the sending session; anything else is shown as unknown origin (new `unknown` relation and prompt source), and does not count as the operator where an operator is required. A message or prompt from a human established by device or account says so (`via`) in the envelope the agent reads and on the recorded prompt. A tool call made for a job is attributed to the session that created it, else unknown. Content blocks, a session prompting itself, and text that starts with `/` without being an advertised command carry the sender envelope. `via` is for display only and changes no permission decision. `POST /sessions/:id/messages` applies the session ACL to a token-proven sender. A job records at creation whether the operator was proven and carries that proof to its calls, so a job without a proven operator identity is not treated as the daemon for reserved compaction; a chat link from one of the owner's Telegram accounts and bots is the owner. Refused compaction prompts and structured answers answer HTTP 403 with a clear sentence. The VS Code extension presents the operator proof on its prompt and MCP calls.
- Updated dependencies [b65741a]
  - @agentproto/provider-kit@0.9.1

## 0.10.2

### Patch Changes

- 51c5662: A repo-scope `local-gh` watch no longer announces "CI success" over a failed check suite that never ran a job. A workflow file GitHub cannot parse settles its suite in `failure` (often `startup_failure`) without a single check run, so the verdict — which read the head's check runs only — saw green while GitHub's merge box was red. The verdict now reads the head's check suites as well, keeping only the newest run of each workflow, settled or not: a rerun that passed, or one still going, supersedes the failure it replaced, exactly as for check runs. `startup_failure` counts as a failing conclusion for suites, a cancelled or still-running suite still is not a failure, and a suite never turns a red head green — only the failure side is read from them. The event's `failed` list now also names the workflow of every failing suite (deduped), the only name a suite that failed without a job has, and its `suites` payload carries the newest run of each workflow only: a superseded `failure` left there would mint a natural key that later reads as an already-reported red.
- 578aba9: Clearer tool guidance and fewer misleading error messages: `tool_help {name:"approval_decide_delegated"}` now returns a full doc for the delegate-profile tool; `task_update` documents its allowed status moves (including why direct `pending` → `done` is refused) in the schema, family doc and long doc, and the refusal explains how to go through `in_progress`/`task_claim`; `sentinel_watch`'s `types` schema and docs name the `session` provider's three event types and how unknown types are refused; `self_inspect`'s `agent_not_found` message lists the paths searched and the available agent ids; `manifest` resolve errors explain missing inline identity fields (`DoctypeSpec.identityField`, a static field or a branch-aware function — `name` for skill/role, `name`/`id` for the two collection branches, propagated by extensions) and unavailable `ref` resolution in user terms instead of `invalid id 'undefined'` / `no resolveRef provided in context`; the MCP Skills extension only announces the `skill-file` resource template when the caller has at least one servable skill (checked cheaply, never failing the MCP request), and `skill_get`'s unknown-skill error lists the visible imported skills (or says there are none) on every unknown-name path. The `agentproto` skill states the daemon's port is configurable (default 18790), says where to discover it, and points to installing the whole skill pack when sibling skills are missing.

## 0.10.1

### Patch Changes

- Updated dependencies [053219d]
  - @agentproto/provider-kit@0.9.0

## 0.10.0

### Minor Changes

- 1210407: `sentinel_list`, `GET /sentinels` and `agentproto sentinel list` take filters `sessionId`, `status` and `subject` (AND), leave expired records out unless asked for (`status` naming them, or `includeEnded`), return the newest 50 by default (`limit`, `0` = no cut) and say what they left out (`total`, `endedOmitted`, `truncated`). `feeds` is returned by `sentinel_list` only when no filter is given, or with `includeFeeds`. `agentproto sentinel list --json` still prints the bare array and writes what was left out to stderr.

  `sentinel_watch` (create and join, MCP and `POST /sentinels`) drops empty or blank names from `types` before anything is stored or checked, so `types: [""]` behaves like no types given instead of storing a watch that never matches.

- 12fb4a3: `sentinel_watch` (MCP and `POST /sentinels`) now refuses a `types` name no provider of the subject can send (`unknown_types`, nothing created, the message lists the real names), refuses a request where none of the types can arrive through the chosen provider (`types_never_sent`), and returns `emits` and `neverSent` on success. Providers declare what they send through the new optional `emittedTypes(subject)`. `agentproto sentinel watch` prints the `neverSent` list as a warning. local-gh's shared poller now also reports failed workflow runs outside a PR, so a repo watch can ask for `github.workflow_run.completed` (one extra `gh run list` per snapshot, only while a live repo-wide watch can receive it; a PR-only feed still costs one `gh` call per snapshot). A `github:` name without an event and action (`github.pull_request`, `github.foo`) is refused.

### Patch Changes

- d2568d6: Sentinel: treat a `cancelled` check as neutral instead of a CI failure. A workflow with `cancel-in-progress` can cancel a superseded check while sibling checks succeed, or leave a whole suite cancelled; both local-gh scopes now roll such a suite up to `neutral` rather than a false CI failure, and a cancelled check is not over-reported as green. A cancelled check rerun as a failure on the same head still emits its CI failure event.
- 9de063f: The repo-scope GitHub sentinel no longer reports `CI success` while a workflow of the head commit is still running. Right after a push, only skipped checks may be registered; they were rolled up as a pass, and the real verdict was then deduplicated away.
- 20979f1: One watcher that cannot be delivered to no longer freezes every other watch on the same repository. The shared GitHub snapshot now moves on after it is handed out; the events of a watcher whose delivery failed are parked in the journal (retried by the replay each tick, delivered once when the target is reachable again) instead of holding the repository's cursor forever, and the failure shows in the watcher's `lastError` until they are delivered. A `sendMessage` to a session id the registry does not hold now throws a typed `SessionUnknownError`, which the sentinel treats as a dead target (parked, watch marked orphaned) rather than a transient failure.
- 712f404: One sentinel per PR and session: the PR auto-link and an explicit `sentinel_watch` fired together (for example a hook that watches the PR right after `gh pr create`) now share one lock and join a single sentinel, instead of creating two that delivered every event twice. When the explicit watch comes first, the auto-link merges into it (types unioned, the more eager urgency wins). Run watches armed by `gh workflow run` take the same lock.
- f12f786: A parked event is now booked as handled only when the journal write succeeded, on every parking path (dead target, retired or superseded session, vanished row, closed subject), not only on a feed delivery failure: a failed write leaves the event unseen so it is offered again, and on a shared feed it reaches the bounded cursor hold. The "parked for replay" error on a watch also clears when the watch is removed, expired or retargeted away, the journal is read once per pass, and `SessionUnknownError` is exported from the runtime package root.
- 446972e: Sentinel: no more false "CI failure" when a check run was cancelled by a newer run of the same check on the same head (a workflow with `cancel-in-progress` that runs on `opened` then on `edited`). Both local-gh scopes (repo GraphQL and per-PR REST) now judge each check by its newest run, like GitHub's merge box. Replayed feed events now claim the (session, event) pair like live ones, so two watches of the same PR for the same session no longer deliver the same replayed event twice. `fetchPrStatus` keeps each check run's `id`.

## 0.9.4

### Patch Changes

- Updated dependencies [baca6ef]
  - @agentproto/delivery@0.3.4

## 0.9.3

### Patch Changes

- a71f4e2: A sentinel whose target session is dead no longer retries its parked events on every tick: one attempt, then it waits until the session comes back. Session follows on explicit session ids are now closed by a periodic sweep once every followed session has ended (not only when an exit event is seen live), and an identical follow (same follower, same selector) updates the existing one instead of creating a duplicate.

## 0.9.2

### Patch Changes

- Updated dependencies [3852d25]
- Updated dependencies [9b14e0b]
  - @agentproto/provider-kit@0.8.0

## 0.9.1

### Patch Changes

- 3ebb25e: Sentinels now cover CI failures an agent used to miss: the PR sentinel is armed as soon as a session's shell runs `gh pr create` (no wait for the turn-end), checks already failing when a watch starts are reported once instead of being swallowed by the baseline, the `local-gh` repo watch reports failed workflow runs outside a PR (`github.workflow_run.completed`), and a session that runs `gh workflow run` gets a time-limited watch on those failures. `sentinel.autoWatchPrs` now defaults to `true` whatever the `gh` auth state read at boot.

## 0.9.0

### Minor Changes

- a27d228: Webhook subscriptions now carry the same cursor as `events/poll` and `events/stream`, and can be replayed from it.

  Each delivered envelope and each `events/subscribe` answer holds a cursor in the poll format: a watermark that never passes a delivery still pending or dead after its retries. Subscribing (or refreshing) with a cursor from any mode replays the journal after it through the outbox, in order and under the original event ids, so a receiver that dedups by id sees no duplicates. A refresh with an old cursor does not resend what was delivered. The binding is stored next to the journal and survives a restart. Event types without a journal keep `cursor: null`.

## 0.8.0

### Minor Changes

- fd45441: Wire delivery supervision into the daemon, off by default (`daemon.deliverySupervision.enabled`, since a check makes real GitHub calls): a periodic check of each push feed, ingress alerts routed to a configurable session (`daemon.deliverySupervision.alertSessionId`) or kept as events, and the feed states and failure rates exposed in `daemon_health` / `GET /health` (`ingress`) and `sentinel_list` (`feeds`).
- 8aa71ed: Delivery supervision for push feeds (AIP-60 feeds, AIP-76 alerts). The GitHub webhook provider now reads the hook's delivery history page by page (`deliveryHealth`), asks GitHub to redeliver (`redeliver`) and sends a ping (`ping`). `createDeliverySupervisor` crosses that history with the inbound journal (received, failed, absent, unknown outside the journal window), redelivers every failure and absence within a bounded budget (20 per check, 100 per hour per hook), tracks the failure rate before and after redelivery, and runs the feed state machine with hysteresis (healthy, suspect, degraded, recovering). Daemon-internal failures are redelivered without alert and only alert past their own threshold. Sources with no delivery history use a declared `expectedCadenceMs` as a silence detector, or stay `unverified`. Alerts (`ingress.degraded`, `ingress.recovered`, `ingress.ownership_lost`, `ingress.internal_errors`) go through a configurable route.
- 784e8a0: Count the daemon's GitHub CLI calls. All daemon `gh` calls now go through one labelled runner factory feeding an `EgressMeter` (bucket per sub-command, `unknown` bucket for unlisted ones), reconciled every 5 minutes against `gh api rate_limit`. `usage_rollup` gains `githubEgress: true` (top callers per bucket plus the unattributed share). `@agentproto/worktree` exposes `setGhExecutor`. `scripts/calibrate-gh-buckets.mjs` is a manual calibration tool.
- 78dacbe: Feed continuity after an outage (AIP-60 feeds). A feed now persists `lastHealthyAt`, `lastIngressAt` and `lastGap`. A new `createFeedContinuity` controller moves a feed to `degraded` at once when its designated public address is gone, shows a machine with no public address as `poll-only` (never alerted, left on its own when an address appears), and on return re-points the held subscription then recovers the history since the last healthy moment: the source's failed or missing deliveries are asked for again and arrive marked `replayed`; a stretch older than the source's retention is covered by a snapshot plus an explicit gap handed to the subscribers. The delivery supervisor gains `check(feedKey, { sinceMs })` and a `hold` predicate, and the webhook provider marks events it asked the source to redeliver as `replayed`.
- 4dcb4e2: Wire feed continuity into the daemon (AIP-60 feeds), when `daemon.deliverySupervision.enabled` is on. The tunnel registry's changes and the ingress proof now re-evaluate every push feed: a lost address degrades the feed at once and holds redelivery, a machine with no public address is `poll-only` without alerts, and a returning address re-attaches the sentinels, re-points the hooks and recovers the history since the last healthy moment. A boot pass catches up what a daemon stop missed. A verified inbound request now persists the feed's `lastIngressAt`. The sentinel runtime gains `reattach()`, the continuity controller gains an `evaluate({ boot })` mode, and a stretch the source could not give back raises an `ingress.gap` alert.
- 9ad3ae1: Shared fallback poller of a feed (AIP-60 feeds): one snapshot poll per feed per minute — never one per sentinel — while the feed's push cannot carry the events (`degraded`, `recovering`, `poll-only`, or no push subscription). Every sentinel watching the feed's scope (`github:o/r`, `github:o/r#N`, `github:o/r*`) is served by that one snapshot and filtered by its own matcher; `local-gh` sentinels are now served by the feed poller instead of polling individually (their feed is fallback-active for them even when its push is healthy, and a feed record is ensured for them), and `sentinel_poll_now` goes through the feed and respects its floor. A global ceiling of 120 fallback polls per hour per source identity is shared across feeds (a feed whose every subscriber is dead is never polled — a snapshot delivered to nobody spends the budget for nothing), and the 15-minute rate-limit backoff is kept. A watcher whose delivery failed holds the feed's snapshot baseline (`pollCursor`), so the events are re-offered next tick (at-least-once, like the poll/ack path).
- 394805a: New built-in sentinel provider `generic-webhook`: a second source on the feed layer, for any emitter that can sign its requests. The HMAC signature is mandatory, each request is journaled, and the provider declares no delivery history, redelivery or catch-up. The feed is shown `unverified` unless an expected cadence is declared; with one, and once delivery supervision is enabled, silence turns it `suspect`, then `degraded`. Sentinels sharing one `hook:<name>` feed each receive every event.

  The `list_sentinel_adapters` tool doc lists the new provider.
  The provider points the emitter at the daemon's public address (refreshed on attach), and an optional expected cadence is read from `AGENTPROTO_GENERIC_WEBHOOK_CADENCE_MS`.

  A generic `hook:<name>` feed with a subscription is now supervised by the daemon wiring (silence detector, no source call).

  A source with neither delivery history nor catch-up now gets an explicit feed gap after a known outage (nothing is replayed or invented).

- 8d4b846: Own the push entry and the hook (AIP-60 feeds, AIP-73 tunnels). The public address webhooks are pointed at is now designated, never guessed: `AGENTPROTO_PUBLIC_URL`, then `ingress.publicUrl` in the config, then the active tunnel with the new role `ingress` (`tunnel_create role:"ingress"`); several candidate tunnels with no designation are an ambiguity and push readiness says so instead of picking the first one. The daemon proves the address reaches only itself before any hook is attached or repointed: the tunnel contract gains an optional `connectors()` (implemented for `cloudflare-managed` through the Cloudflare API; more than one connector is a certain conflict) and every other provider is covered by an in-band probe, `GET /.well-known/agentproto/ingress-probe?nonce=` (HMAC with a dedicated key, 8 probes at start then 3 a minute, rate limited per client and globally with a 429). A feed records the instance that owns its hook: a hook aimed at another live ingress is never repointed, the feed carries the reason in `ingressConflict` (its health `state` is left to the delivery supervision), and the owner's address change is followed without a restart (`repointAll`, driven by the tunnel registry's new `onChange`). `TunnelRegistry` gains `onChange`/`connectors`; `SentinelPublicUrlResolver` is now a callable with an optional `problem()`.
- 3c4f6a3: Add the feed registry and the optional source-adapter capabilities of AIP-60 (feeds). A feed (`github:owner/repo`) now owns the repository hook (route key, hook id, secret, address), a persisted health state, a catch-up cursor, the ingress owner and a bounded natural-key dedup window, in `sentinel-feeds.json` (0600). The previous `sentinel-webhooks.json` is migrated on first load without losing a route key or a secret, and is left untouched; the webhook provider and `WebhookHookStore` keep their API. `SentinelProviderHandle` gains optional capabilities (`feedKey`, `naturalKey`, `retentionMs`, `expectedCadenceMs`, `deliveryHealth`, `redeliver`, `catchUp`, `snapshotPoll`, `ping`); a provider that declares none behaves as before. `SentinelEvent` gains `replayed`: a replayed event never resumes a dead session (it is parked or routed to a live parent), only triggers delivery, and one sentinel's replayed events are grouped into a single notice. `WebhookHookStore` gains a `feeds` member (the registry it views); external implementers of that interface must add it.
- 66f876c: Deduplicate push and snapshot reports of one GitHub fact (AIP-60, feeds: natural key and `replayed`). The repository-scope snapshot of `local-gh` now also reads `closedAt`, `merged`, each review's `databaseId` and the head commit's check suites (app and workflow) in the same GraphQL query, and exposes `snapshotPoll(feed, cursor)`, whose events are marked `replayed`. Push events carry `closed_at` and `review_id`. A table of natural keys (opened, ready, closed, synchronize, review, CI suites) is shared by the `webhook` and `local-gh` providers, and the runtime consults the feed's persisted `seenNatural` window before the per-sentinel `seen` check and before any delivery side effect; a key is recorded only once the event is settled, so a failed delivery is retried. The daemon wires the shared feed registry into the sentinel runtime. A fact without a recognisable twin (comments, reopened PRs) is still delivered. Natural keys cover the repository-scope snapshot only; a PR-scoped `local-gh` watch (one `gh pr view` per PR) is unchanged and does not dedupe against the webhook.

### Patch Changes

- 3390363: Slim the largest MCP tool declarations and add a curated `antigravity` surface profile.

  `agy acp` (Antigravity) applies a per-session budget on MCP tool declarations and, once over it, keeps the smallest serialized tools — evicting the control-plane tools whose schemas are the biggest (`agent_start`, `session_*`, `message_*`, `policy_*`, `task_*`). Move the long per-field prose of those tools to `tool_help` and advertise opaque nested schemas where the detail is rarely needed, so the declarations shrink substantially (e.g. `agent_start` ~17.9 KB → ~8.7 KB, `policy_attach` ~9.4 KB → ~1.3 KB, `session_tree` ~3.4 KB → ~1.2 KB).

  An Antigravity spawn now mounts the daemon self-gateway with `?profile=antigravity` (eager), a curated supervision/control set that excludes the bulky `cron_*`/`workflow_*`/`app_*`/tunnel/admin families, keeping the whole eager surface under the observed ~54 KB budget. Other harnesses are unchanged. A budget-guard test fails if the antigravity surface or its largest tool creeps back up.

- a7dc9f5: The `local-gh` fallback provider polls one sentinel at most once a minute and waits 15 minutes after a GitHub rate limit instead of retrying within 30 s. `sentinel_poll_now` keeps that floor and says so. The agentproto skill now tells agents to wait for the PR, CI and review events the daemon already receives instead of looping on `gh run view` or `gh pr checks`.
- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- d847c78: Sentinels no longer deliver the same event twice to one session. The runtime now delivers a given event id to a given target session at most once, whatever the number of matching sentinels (bounded, time-limited memory; a failed send releases the claim so the event is retried). `sentinel_watch` is idempotent per (subject, target session): a watch on a subject the session already watches through a live sentinel, such as a PR the daemon auto-watched when the session opened it, returns that sentinel with `reused: true` and merges the request into it (types unioned, the more eager urgency and `until: "never"` win, a given `batchMs` or `expiresAt` replaces the old value) instead of creating a twin. The retirement sweep no longer moves a retired child's sentinel onto its parent when the parent already has a watch on the same subject, including one that has already ended, and leaves an ended watch where it is; re-pointing a superseded session's sentinels onto a successor that already watches the subject now cancels them instead.
- Updated dependencies [0223ee2]
  - @agentproto/delivery@0.3.3
  - @agentproto/provider-kit@0.7.2

## 0.7.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/delivery@0.3.2
  - @agentproto/provider-kit@0.7.1

## 0.7.1

### Patch Changes

- 89258dd: Weekly dependency refresh (minor-patch).

  Held back: `@mastra/code-sdk` stays at 1.14.0 via a root `pnpm.overrides` entry.

  From 1.16.0, `@mastra/code-sdk` declares `@mastra/core` as a peer (`>=1.80.0`)
  instead of an exact dependency, so pnpm binds it to this workspace's deliberately
  pinned `@mastra/core@1.66.0` — a version whose "exports" map does not define the
  `./knowledge` subpath that code-sdk's dist imports, which makes importing
  `@agentproto/adapter-mastracode-inprocess` (and every CLI test that imports it)
  fail with `Package subpath './knowledge' is not defined by "exports"`. 1.14.0 is
  the resolution this lockfile already proved green, so the hold pins it exactly
  rather than float onto an untested 1.15.x. Lift the hold once the
  mastracode-inprocess adapter moves to a `@mastra/core` that exports
  `./knowledge` (>= 1.78.0).

- Updated dependencies [5b792bc]
- Updated dependencies [765660d]
- Updated dependencies [1741e68]
- Updated dependencies [89258dd]
  - @agentproto/delivery@0.3.1
  - @agentproto/provider-kit@0.7.0

## 0.7.0

### Minor Changes

- a786b17: Sentinels mark CI events for a superseded head commit instead of forwarding them as-is.

  `@agentproto/sentinel`: per PR subject, the runtime keeps the current head sha and a bounded set of KNOWN superseded shas (per sentinel, persisted as `prHeads`), learned from `github.pull_request.*` events: a `synchronize`'s `before` sha (the normalizer now keeps `before` in `data`) and any previously recorded head. A `check_suite` or `workflow_run` event whose `head_sha` is a known superseded sha is delivered with `data.stale: true`, `data.current_head_sha`, a `[superseded]` summary prefix and `levelHint: 1`, at `fyi` urgency even with `delivery.apply` off, and never counts as terminal. It is never dropped. A CI event for a sha never seen (for example the new head whose `synchronize` has not arrived yet) is not marked, so out-of-order webhook deliveries cannot demote a real failure. Heads are learned before the per-clause `types` filter, and a PR's terminal event clears its entry. The rule runs in the shared per-event pipeline, so `webhook`, `agentpush` and polled providers all get it. New module `sentinel-head-tracker.ts` (`trackHead`, `markSuperseded`, `isStaleCiEvent`).

  `@agentproto/delivery-github`: new `superseded` classifier, ahead of the failure rule, ranks a `check_suite` / `workflow_run` event with `data.stale === true` at level 1 (`fyi`); `isSupersededEvent` is exported.

## 0.6.0

### Minor Changes

- bf69bc9: Add the `delivery.apply.types` switch so a classified level can drive delivery (wake/fyi/drop; an applied level 3 is delivered as a wake and never downgraded or dropped) per event type, shadow by default, for both session follows and sentinels.
- 65633db: Sentinel signal routing, shadow only: a `sentinel.routes` rule table (match subject/types/from, `via` providers, `fallback`, `do: deliver | forward | drop`, `target`, `mode`) resolved most-specific-first, then list order, with visible `builtin:` defaults; an explicit `provider` still wins. `sentinel_watch` and `POST /sentinels` stamp the decision as `route` on the sentinel and log one line to `~/.agentproto/sentinel-routing.jsonl`, but the provider actually used is unchanged. New read-only `sentinel_routes` MCP tool, `GET /sentinels/routes[/explain]` and `agentproto sentinel routes [list|explain <subject>]`. `sentinel.autoWatchPrs`, `sentinel.autoWatchUrgency`, `sentinel.routes` and `sentinel.routing.mode` are now registered config keys.
- 3f92da0: Record a shadow `grant` verdict (`allow`, `deny`, `unknown` or `error`) on every delivery ledger line. The check observes publish and wake capabilities but never changes delivery; a throwing or slow decision leaves delivery untouched and is recorded as `error`.

### Patch Changes

- 900e930: Stop the PR auto-linker creating two identical sentinels for one PR: concurrent links for the same (PR, target session) are now guarded in flight, and `recordOpenedPr` dedupes on the PR url alone instead of (adapter, url).
- Updated dependencies [bf69bc9]
- Updated dependencies [3f92da0]
  - @agentproto/delivery@0.3.0

## 0.5.0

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

### Patch Changes

- 88087a1: Add an opt-in `claude-socket` wake adapter for external Claude Code sessions. When `daemon.claudeSocketWake` is true, a level 2 or higher message (next-turn, steer) to a `cc:<session_id>` row is delivered directly to the idle Claude Code process over its per-session unix socket, using the two-frame auth/user wire protocol; the message is consumed rather than also parked in the inbox, so a later Stop/UserPromptSubmit hook cannot re-inject it. Level 1 (fyi), `bypassPermissions` targets, and missing, non-socket, or foreign-owned registration/socket/key all fall back to the existing inbox delivery and report the reason on the send result. The `Notification` hook now refreshes the external row's liveness (POST /sessions/:id/touch), and `hook install` registers it alongside the existing inbox hooks.
- d30132f: Route a retired follower's digest to its live parent with its level kept and `routedTo` in the ledger, replay parked follow digests when the follower respawns (the retirement sweep replays before cancelling), and forward a sentinel notice for a closed session at its own level.
- Updated dependencies [c62b5de]
- Updated dependencies [898175f]
  - @agentproto/delivery@0.2.0

## 0.4.0

### Minor Changes

- cbbbee8: Add the append-only delivery ledger schema and writer, and make the sentinel record into it.

  - `@agentproto/delivery`: pure `LedgerLine` / `LedgerProducer` / `LedgerOutcome` types in the root entry, plus an opt-in `@agentproto/delivery/ledger-writer` subpath that appends one JSON line per delivery decision. The writer never throws and creates its parent directory with mode `0600`; the root entry stays I/O free.
  - `@agentproto/sentinel`: each delivered sentinel event appends one ledger line after the outcome is known (`delivered`, `queued`, `inbox`, `retargeted`, `parked`, `dropped`, or `duplicate`), carrying the triage `level`, `rule`, `repeatKey` and the message id. `sentinel-triage.jsonl` is no longer written; existing files are left in place. Delivery behaviour is unchanged.

### Patch Changes

- 7f9ea8b: New `@agentproto/delivery` package: the pure core of the delivery kernel (`Envelope`, `Level`, `levelToTier`, `computeLevel`, `createClassifierRegistry`, `RecentKeys`), with no I/O and no producer knowledge. `@agentproto/sentinel` now takes `RecentKeys` from it and re-exports it unchanged.
- Updated dependencies [7f9ea8b]
- Updated dependencies [cbbbee8]
  - @agentproto/delivery@0.1.0

## 0.3.0

### Minor Changes

- e45c909: The session message envelope now carries `from.relation: "granted"` (no tree edge, an allowance or grant admitted the send) instead of `"peer"`, plus `from.agentSlug` (the sender's AIP-42 agent); `from.role` stays one more release, deprecated.
  `"peer"` stays in the relation unions as a deprecated member (never produced): stored records are read as `granted`, exported records keep the historical value. The transcript exporter does not carry `from.agentSlug` (like `from.role`/`adapter`); it stays on the live/stored envelope. `@agentproto/sentinel` mirrors both changes, so it is a minor bump.
- 4a1139a: Give PR-watch sentinels one owner rule: the auto-linked `auto:pr#N` sentinel now targets the session that recorded the PR and that session's live parent, and a sentinel whose target is dead or retired with no successor is re-targeted to the live parent (rather than parked) so the supervisor is never left blind. `sweepWiringLifecycle` follows the same rule. Adds the optional `resolveParentSession` auto-link option and wires it from the gateway.
- 8c87741: Sentinel now redelivers events parked in `sentinels-parked.jsonl` once their sentinel gets a reachable target again: `SentinelRuntime.replayParked(sessionId?)` redelivers and drops the delivered journal lines, each poll tick replays for sentinels whose target changed since the last attempt (covering retargets and daemon boot), and the daemon replays for a session on `session:spawned`. Events parked because their subject was already closed are marked `replay: false` and never replayed.

  The daemon wires the new hook so a session that registers receives notices parked while it was unreachable.

- 4a1139a: One owner rule for PR watches: the auto-linked `auto:pr#N` sentinel now reaches the session the PR was recorded on AND that session's live parent (the supervisor), so a supervisor that opens a PR for an executor, or a reconciler that discovers it on the executor, never leaves the supervisor blind. When a sentinel's target is dead or retired with no successor, the notice is delivered to the live parent and the sentinel is re-targeted there instead of being parked and orphaned; `sweepWiringLifecycle` follows the same rule (re-point to the live parent, cancel only when none exists).
- 8c87741: Events parked in `sentinels-parked.jsonl` (target dead, retired or unresumable) are now redelivered once when their sentinel gets a reachable target again: the sentinel runtime exposes `replayParked(sessionId?)`, each poll tick replays for sentinels whose target changed since the last attempt (covers retargets and daemon boot), and the daemon replays for a session on `session:spawned`. Delivered lines are dropped from the journal; events parked because their subject was already closed are marked `replay: false` and never replayed.
- 4464e19: Sentinel triage treats `changes_requested` reviews and `action_required` check conclusions as wake-class (failure) verdicts, compares verdicts case-insensitively, and the `local-gh` provider now emits review `data.state` in lowercase so it matches the webhook provider (`CHANGES_REQUESTED` becomes `changes_requested`). Triage stays observation-only.

### Patch Changes

- Updated dependencies [3f90a9d]
  - @agentproto/provider-kit@0.6.0

## 0.2.0

### Minor Changes

- 07daf79: Extract the AIP-60 sentinel primitive into the new `@agentproto/sentinel` package. The sentinel store, runtime, providers, MCP tools and webhook outbox now live there; `@agentproto/runtime` depends on the package and re-exports the same public names.
- 07daf79: Extract the AIP-60 sentinel primitive into the new `@agentproto/sentinel` package (store, runtime, providers, MCP tools, webhook outbox). `@agentproto/runtime` now depends on the package through a runtime-owned platform-port layer and re-exports the same public names, so its API is unchanged.

### Patch Changes

- Updated dependencies [76003b9]
  - @agentproto/provider-kit@0.5.0
