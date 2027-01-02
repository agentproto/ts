---
name: Repo Maintenance
id: maintain
description: >-
  Plan worktree_gc + branch_gc, fan a review agent out over up to
  `maxReviews` unreviewed branch candidates, newest first (small model for a
  small residual, large model otherwise), verify every candidate got a verdict, optionally apply
  (reclaim-only) worktree/branch gc, and report — plus an operator
  notification when `notify` is set. Entry-based (see entry.mjs): the
  `review` map step's per-candidate model selector is a real run-time
  function, which the pure-.md path cannot express (`defineWorkflow` rejects
  a non-string `model` — "a run-time selector is only available on the
  TS-authored runtime step").
version: 0.1.0
entry: ./entry.mjs
inputs:
  repoRoot:
    type: string
    description: Absolute path to the git repo. Wins over `workspaceSlug`.
  workspaceSlug:
    type: string
    description: Workspace slug. The active workspace when both are omitted.
  applyMerged:
    type: boolean
    description: Execute branch_gc/worktree_gc (reclaim-class only) after review.
    default: false
  applyReviewed:
    type: boolean
    description: >-
      With `applyMerged`: also reclaim `review`-class branches whose stored
      verdict agreed (`branch_gc` includeReviewed true), and remove the
      worktree (never the branch) of each reviewed held worktree whose verdict
      agreed: worktree_gc re-checks it first (same tip and index, clean, idle,
      no open PR, an agreeing stored verdict for the exact tip) and skips it
      with the reason otherwise. That branch then goes through the same
      branch_gc rung in the same run. branch_gc refuses an approval below its
      line-coverage guard (default 95%) unless its verified-pr pass proves
      it. Default false.
    default: false
  requireOperatorBelowGuard:
    type: boolean
    description: >-
      With `applyReviewed`: turn branch_gc's verified-pr pass off, so a
      verdict under the line-coverage guard is only reclaimed after an
      operator approval. By default that pass reclaims a superseded verdict
      whose cited PR the forge confirms merged into base when every file with
      uncovered lines is touched by that PR, a consumed `.changeset/*.md`, or
      a path base deleted or moved after that PR merged. Default false.
    default: false
  reviewModelSmall:
    type: string
    description: >-
      Model for a review candidate with residualFileCount <= 3. Default: the
      `review.small` model role (repo agentproto.json `models` > daemon config
      `models` > built-in).
  reviewPreset:
    type: string
    description: >-
      Model role preset for this run (opus, sonnet, haiku, go-free,
      free-sonnet — see `model_roles`). Default: the daemon's
      `modelRolePreset`, else the built-in roles. `reviewModelSmall` /
      `reviewModelLarge` still win. Each reviewer spawns on the adapter its
      model requires (an `opencode-go/…` model runs on opencode).
  reviewModelLarge:
    type: string
    description: >-
      Model for a review candidate with residualFileCount > 3, and the retry
      reviewer. Default: the `review.large` model role (repo agentproto.json
      `models` > daemon config `models` > built-in).
  reviewProfileSmall:
    type: string
    description: >-
      Named auth profile for the `reviewModelSmall` reviewer (its spawn's
      `access.profileRef`). Ignored without `reviewModelSmall`.
  reviewProfileLarge:
    type: string
    description: >-
      Named auth profile for the `reviewModelLarge` reviewer and the retry
      reviewer. Ignored without `reviewModelLarge`.
  maxReviews:
    type: number
    description: >-
      Most review candidates to review this run — newest tip first, then the
      larger residual. The rest are reported as not reviewed this run; tips
      with a stored verdict are not reviewed again (except the one-time
      `rereviewUncited` re-reviews, which count against this cap and come
      after every unreviewed tip), so daily runs walk the backlog.
    default: 40
  rereviewUncited:
    type: boolean
    description: >-
      Re-review, once per tip, a tip whose stored verdict says superseded
      (triage and gate), agreed, cites no PR (no `landedIn`, no `#N` in
      gate.reason/evidence) and sits under branch_gc's line-coverage guard:
      the verified-pr pass cannot reclaim it without a cited PR. The reviewer
      is asked to find and cite the merged PR that landed the work, or change
      the verdict. Re-reviews count against `maxReviews` and are queued after
      every unreviewed tip (newest first). A tip whose stored verdict already
      replaced an earlier one (`revision` in the store) is never picked, so a
      re-review that again cites no PR is not repeated. Off when
      `requireOperatorBelowGuard` is true.
    default: true
  maxEmptyTurnShare:
    type: number
    description: >-
      Mark the run `failed` (not `done`) when more than this share (0..1) of
      the reviewer turns it started end with an empty turn, commonly an auth
      failure or an invalid model id. The report then names the model role,
      model, adapter and profile.
    default: 0.5
  probeReviewer:
    type: boolean
    description: >-
      Before the review fan-out, run one cheap probe turn on each review model
      role the queue needs (same model, adapter and profile as the real turns).
      A failing probe aborts the run early, as failed, without reviewing
      anything.
    default: true
  rereviewSalvage:
    type: boolean
    description: >-
      Re-review, once per tip, a tip whose stored verdict is salvage when base
      gained more than `salvageRereviewMoved` commits since the verdict was
      recorded (verdicts are keyed by sha only, so a verdict on an old base is
      otherwise never checked). Counts against `maxReviews`, after every
      unreviewed tip.
    default: true
  salvageRereviewMoved:
    type: number
    description: Base commits since a salvage verdict that trigger its re-review.
    default: 100
  salvageStaleDays:
    type: number
    description: >-
      A salvage verdict older than this many days is reported as
      `stale-salvage` (re-review or abandon, with its age), a newer one as
      `pr-candidate` (with the reviewer's proposed PR title, clean/conflict
      merge status and the `gh pr create` command that opens it). Nothing is
      deleted; no PR is opened unless `openDraftPrs` is on.
    default: 14
  openDraftPrs:
    type: boolean
    description: >-
      Open each `pr-candidate` already on the remote with no open PR as a
      DRAFT PR (`gh pr create --draft` in the repo, with the reviewer's
      proposed title). A local-only branch is never pushed by the run. Unset:
      the daemon config `maintain.salvage.openDraftPrs`, default false.
  resolveLeftovers:
    type: boolean
    description: >-
      With `applyMerged`: settle what stopped sessions left behind, once quiet
      for 1 to 48 h depending on how the last session ended (or for the repo's
      `gc.minIdleHours` when set). Uncommitted changes
      and detached commits are committed on a branch, locally, for the next
      run's review. A `salvage` tip is pushed (never unpushed work to a public
      repo, never a possible secret), opened as a draft PR, and its worktree
      removed; the branch stays. Anything doubtful is left untouched and listed
      under "Needs your answer". Replaces the `openDraftPrs` pass.
    default: false
  maxDraftPrs:
    type: number
    description: >-
      With `resolveLeftovers`: most draft PRs opened per run. The rest wait for
      the next one.
    default: 5
  reviewHeldWorktrees:
    type: boolean
    description: >-
      Also review branches held only because they're checked out in an idle,
      clean linked worktree with no open PR (tip at least 3 days old). When
      the reviewer agreed, only the worktree goes, never its branch: with
      `applyMerged` and `applyReviewed` true, worktree_gc removes it after its
      apply-time re-check and the report gives each outcome (removed, or
      skipped with the reason); otherwise the report prints the safe manual
      command `agentproto worktree rm <path> --keep-branch`. Either way the
      branch is then judged by branch_gc's line-coverage guard.
    default: true
  notify:
    type: object
    description: >-
      Optional operator notification target
      (`{ provider?, alias?, address?, source? }`) to notify with the report
      when set. Omit for no notification. `provider` defaults to `telegram`
      (the daemon's own bot token); `agentpush` is the only other implemented
      provider. `alias` picks the imported MCP alias (agentpush) or bot-token
      alias (telegram). `address` is the recipient (telegram chat id /
      agentpush contact_ref). `source` is agentpush's channel (required for
      agentpush) and is ignored by telegram. The legacy `channel` field:
      `channel: telegram|agentpush` names the provider, any other value is the
      agentpush channel.
  lowDiskFreeGb:
    type: number
    description: >-
      Alert through `notify` when free space on the volume holding the repo
      or its worktrees drops below this many GiB. Unset: the daemon config
      `maintain.lowDiskFreeGb`, else the workflow default (20).
outputs: {}
steps:
  - id: modelRoles
    kind: tool
    name: Resolve the reviewer model roles
    tool: model_roles
    inputs:
      repoRoot: $input.repoRoot
      workspaceSlug: $input.workspaceSlug
      roles:
        - review.small
        - review.large
      inputs:
        review.small:
          model: $input.reviewModelSmall
          profile: $input.reviewProfileSmall
        review.large:
          model: $input.reviewModelLarge
          profile: $input.reviewProfileLarge

  - id: worktreeGcPlan
    kind: tool
    name: Plan worktree gc
    description: >-
      `wait: true` — without it worktree_gc falls back to a background job
      after 25 s and returns a bare jobId instead of the plan. `timeout_ms` is
      this step's own call ceiling (AIP-53 "Call timeout"): the tool contract
      bounds a call at 30 s, which a plan over the largest repos outlasts (the
      run failed with "tool 'worktree_gc' timed out after 30000 ms"). It stays
      under the workflow's own 600 s so the step answers with its own timeout.
    tool: worktree_gc
    timeout_ms: 570000
    inputs:
      repoRoot: $input.repoRoot
      workspaceSlug: $input.workspaceSlug
      apply: false
      wait: true

  - id: planTargets
    kind: transform
    name: One item for each tolerant plan map
    description: >-
      Entry-based. The branch and checkpoint plans run as the only item of a
      map with `onError: collect`, so a failed plan (a refused `ls-remote
      origin`, a repo with no resolvable base) is recorded and reported
      instead of stopping the worktree gc and the report.

  - id: branchGcPlanTry
    kind: map
    name: Plan branch gc (tolerant)
    description: >-
      No `base`: branch_gc takes the remote's default branch (`origin/HEAD`)
      and fails with a clear `no base` reason when a repo has none.
    over: $steps.planTargets
    onError: collect
    steps:
      - id: branchGcPlanCall
        kind: tool
        tool: branch_gc
        inputs:
          repoRoot: $input.repoRoot
          workspaceSlug: $input.workspaceSlug
          apply: false
          includeReviewed: false
          full: true
        timeout_ms: 570000

  - id: branchGcPlan
    kind: transform
    name: Branch gc plan, or the reason it failed
    description: Entry-based - see entry.mjs's tolerantOutcome.

  - id: checkpointGcPlanTry
    kind: map
    name: Plan sandbox checkpoint gc (tolerant)
    description: >-
      Always a dry run: classifies the stale `agentproto-checkpoint/*` refs a
      dead sandbox left on the remote as safe / keep / unknown.
    over: $steps.planTargets
    onError: collect
    steps:
      - id: checkpointGcPlanCall
        kind: tool
        tool: sandbox_checkpoint_gc
        timeout_ms: 570000
        inputs:
          repoRoot: $input.repoRoot
          workspaceSlug: $input.workspaceSlug
          apply: false
          wait: true

  - id: checkpointGcPlan
    kind: transform
    name: Checkpoint gc plan, or the reason it failed
    description: Entry-based - see entry.mjs's tolerantOutcome.

  - id: gcPlanStatus
    kind: transform
    name: Repo root and which verify/apply calls run
    description: >-
      Entry-based. A failed branch plan skips branchGcVerify and
      branchGcApply; a failed checkpoint plan skips checkpointGcApply. The
      other parts always run.

  - id: reviewQueue
    kind: transform
    name: Queue unreviewed review candidates, one per branch name
    description: >-
      Entry-based — no string expression language for `compute` in the
      declarative manifest. With `reviewHeldWorktrees` (default true) it also
      queues branches branch_gc held only for `worktree` when worktreeGcPlan
      shows that worktree idle, clean and without an open PR (entry.mjs's
      reviewableWorktrees). See entry.mjs's buildReviewQueue: dedupes by tip
      sha, then merges candidates whose refs share one branch name (a local
      branch and its remote twin review together even when their tips
      diverged — the newest tip is primary, the older ones ride along as
      otherTips), skips names whose every tip already carries a stored
      verdict, and orders newest first, then the larger residual. With
      `rereviewUncited` (default true) it then appends the one-time
      re-reviews (see "Re-reviewing uncited superseded verdicts" below).

  - id: reviewCandidatesPlanned
    kind: transform
    name: Take this run's share of the queue
    description: Entry-based — the first `maxReviews` of reviewQueue.

  - id: reviewProbeTargets
    kind: transform
    name: One probe target per review model role the queue needs
    description: >-
      Entry-based, see entry.mjs's reviewProbeTargets (off with
      `probeReviewer: false`).

  - id: reviewProbe
    kind: map
    name: Pre-flight probe turn on each review model role
    description: >-
      One trivial agent turn per role, on the same model, adapter and billing
      profile as the real review turns. Tolerant (`onError: collect`);
      `reviewProbeHealth` reads the outcome.
    over: $steps.reviewProbeTargets
    parallelism: 1
    onError: collect
    steps:
      - id: reviewProbeTurn
        kind: agent
        agent:
          ref: "@agentproto/repo-maintenance-reviewer"
        cwd: $item.cwd
        prompt: Pre-flight check of the review model. Reply with the single word OK. Do not call any tool.

  - id: reviewProbeHealth
    kind: transform
    name: Did the probe turn(s) answer
    description: Entry-based - see entry.mjs's reviewProbeHealth.

  - id: reviewCandidates
    kind: transform
    name: The candidates the review map runs
    description: >-
      Entry-based - reviewCandidatesPlanned, or none when the probe failed
      (the run aborts early instead of failing one turn per candidate).

  - id: reviewWorktreePaths
    kind: transform
    name: Name each candidate's disposable review worktree
    description: >-
      Entry-based. Every candidate carries `reviewWorktree`, a detached
      worktree path under the OS tmp dir (`agentproto-maintain-review/`),
      never the live checkout. This step lists them for the cleanups.

  - id: review
    kind: map
    name: Review every unmerged branch
    description: >-
      One reviewer-agent turn per branch name, parallelism 4. Model is
      picked per item by entry.mjs: sonnet when residualFileCount <= 3, else
      opus (the `review.small` / `review.large` model roles). The agent records its verdict via branch_gc_verdict — one call
      PER tip the item carries (an item may hold a local + a remote tip that
      diverged); this step never applies anything. After the turn,
      branch_gc_verdict_get checks the store for EVERY tip; with any
      verdict missing, the SAME session is re-prompted once, then one fresh
      large-model reviewer retries, and only then are the still-missing tips
      left as gaps. Each item first creates its own
      detached review worktree of the primary tip (`branch_gc_review_worktree`),
      runs its reviewers there — never in the live checkout — and removes it
      last. Three spawn
      failures in a row open the engine's circuit breaker: the remaining
      candidates are not started and are reported as not reviewed. See
      entry.mjs for the body.
    over: $steps.reviewCandidates
    parallelism: 4
    onError: collect
    steps:
      - id: reviewOne
        kind: agent
        agent:
          ref: "@agentproto/repo-maintenance-reviewer"
        prompt: See entry.mjs — mustache-templated over $item + branchGcPlan.

  - id: reviewCleanup
    kind: tool
    name: Remove every review worktree
    description: >-
      An item that failed never reached its own removal — clear them all
      before anything re-plans or gc's worktrees. The entry's `finally`
      block runs the same removal again whatever happens (failure, cancel).
    tool: branch_gc_review_worktree
    inputs:
      repoRoot: $steps.gcPlanStatus.repoRoot
      workspaceSlug: $input.workspaceSlug
      action: remove
      paths: $steps.reviewWorktreePaths

  - id: branchGcVerifyTry
    kind: map
    name: Re-plan to pick up recorded verdicts (tolerant)
    over: $steps.gcPlanStatus.branchTargets
    onError: collect
    steps:
      - id: branchGcVerifyCall
        kind: tool
        tool: branch_gc
        timeout_ms: 570000
        inputs:
          repoRoot: $input.repoRoot
          workspaceSlug: $input.workspaceSlug
          apply: false
          includeReviewed: false
          full: true

  - id: branchGcVerify
    kind: transform
    name: Verify plan, or the reason it failed / was skipped
    description: Entry-based - see entry.mjs's tolerantOutcome.

  - id: salvageFollowUp
    kind: transform
    name: Next action for every salvage verdict (pr-candidate or stale-salvage)
    description: Entry-based - see entry.mjs's buildSalvageFollowUp.

  - id: draftPrConfigTargets
    kind: transform
    name: Read the draft PR config unless the openDraftPrs input decides
    description: Entry-based - one target when `openDraftPrs` is unset, else none.

  - id: draftPrConfig
    kind: map
    name: Read maintain.salvage.openDraftPrs
    description: >-
      One `config_get` of `maintain.salvage.openDraftPrs`. `onError: collect`:
      a config that cannot be read leaves the draft PR pass off.
    over: $steps.draftPrConfigTargets
    parallelism: 1
    onError: collect
    steps:
      - id: draftPrConfigGet
        kind: tool
        tool: config_get
        inputs:
          keys: [maintain.salvage.openDraftPrs]

  - id: draftPrTargets
    kind: transform
    name: Pushed pr-candidates with no open PR, when the draft PR pass is on
    description: Entry-based - see entry.mjs's draftPrTargets.

  - id: draftPrs
    kind: map
    name: Open each draft PR
    description: >-
      Entry-based - one `gh pr create --draft` per target, run in the repo
      with the title and body as argv (never shell-interpolated). `onError:
      collect`: a refused create is reported on its row, never fatal.
    over: $steps.draftPrTargets
    parallelism: 1
    onError: collect
    steps:
      - id: draftPrOpen
        kind: gate
        command: sh

  - id: gaps
    kind: transform
    name: Review candidates with no recorded verdict
    description: Entry-based — see entry.mjs's computeReviewGaps.

  - id: verdictLookupTips
    kind: transform
    name: Tips whose stored verdict the report needs the reason of
    description: Entry-based - see entry.mjs's verdictLookupTips.

  - id: verdictRecords
    kind: map
    name: Read the stored verdict record of each tip (for the report's reasons)
    description: >-
      Tolerant (`onError: collect`) `branch_gc_verdict_get` per tip: the plan
      entry's verdict summary has the triage verdict but not its reason.
    over: $steps.verdictLookupTips
    parallelism: 4
    onError: collect
    steps:
      - id: verdictRecordGet
        kind: tool
        tool: branch_gc_verdict_get
        inputs:
          repoRoot: $steps.branchGcPlan.plan.repoRoot
          sha: $item.sha

  - id: reviewedWorktreePaths
    kind: transform
    name: Agreed held worktrees worktree_gc may remove (applyReviewed only)
    description: >-
      Entry-based - see entry.mjs's reviewedWorktreePaths. Empty unless
      `applyMerged` and `applyReviewed` are both true.

  - id: leftoverRequests
    kind: transform
    name: Idle leftovers to settle (resolveLeftovers only)
    description: >-
      Entry-based - see entry.mjs's leftoverRequests. Empty unless
      `applyMerged` and `resolveLeftovers` are both true.

  - id: leftoverTargets
    kind: transform
    name: One leftover call when there is something to settle, and its PR cap
    description: Entry-based.

  - id: leftoverResolveTry
    kind: map
    name: Settle the leftovers (tolerant)
    description: >-
      `worktree_gc` with `leftovers` does only that: each request is re-checked
      from scratch, then parked (committed locally) or published (pushed, draft
      PR, worktree removed). A refusal changes nothing and carries its reason.
    over: $steps.leftoverTargets.over
    onError: collect
    steps:
      - id: leftoverResolveCall
        kind: tool
        tool: worktree_gc
        inputs:
          repoRoot: $input.repoRoot
          workspaceSlug: $input.workspaceSlug
          apply: true
          leftovers: $steps.leftoverRequests
          maxNewPrs: $steps.leftoverTargets.maxNewPrs
          wait: true
        timeout_ms: 570000

  - id: leftoverResolve
    kind: transform
    name: Leftover outcomes, or the reason the call failed
    description: Entry-based - see entry.mjs's tolerantOutcome.

  - id: worktreeGcApply
    kind: tool
    name: Apply worktree gc
    description: >-
      Applies the plan the review ran against (`expectedPlan`), re-checking
      every entry. `reviewedPaths` is the reviewed tier: each held worktree
      listed there is removed WORKTREE ONLY (`removed-keep-branch`) when it is
      still unchanged, clean, idle, without an open PR, and the verdict store
      agrees for its exact tip; otherwise `skipped-stale` with the reason.
      Runs before branchGcApply, so the kept branch is judged by branch_gc's
      line-coverage guard in the same run.
    tool: worktree_gc
    inputs:
      repoRoot: $input.repoRoot
      workspaceSlug: $input.workspaceSlug
      apply: $input.applyMerged
      salvageDirty: false
      expectedPlan: $steps.worktreeGcPlan.plan
      reviewedPaths: $steps.reviewedWorktreePaths
      wait: true
    timeout_ms: 570000

  - id: branchGcApplyTry
    kind: map
    name: Apply branch gc (reclaim only unless applyReviewed; tolerant)
    description: >-
      `apply` is $input.applyMerged — a dry-run plan again when false.
      `includeReviewed` is $input.applyReviewed: only with `applyMerged` and
      `applyReviewed` true does an agreed `review`-class verdict get applied,
      and branch_gc's line-coverage guard (default 95%) can still refuse it
      when its verified-pr pass (off with requireOperatorBelowGuard) cannot
      prove it either. branch_gc re-plans on apply and re-classifies every
      entry right before deleting it. Skipped when the branch plan failed.
    over: $steps.gcPlanStatus.branchTargets
    onError: collect
    steps:
      - id: branchGcApplyCall
        kind: tool
        tool: branch_gc
        timeout_ms: 570000
        inputs:
          repoRoot: $input.repoRoot
          workspaceSlug: $input.workspaceSlug
          apply: $input.applyMerged
          includeReviewed: $input.applyReviewed
          requireOperatorBelowGuard: $input.requireOperatorBelowGuard
          scopes: [local, remote, orphan]
          full: true

  - id: branchGcApply
    kind: transform
    name: Branch gc apply result, or the reason it failed / was skipped
    description: Entry-based - see entry.mjs's tolerantOutcome.

  - id: checkpointGcApplyTry
    kind: map
    name: Apply sandbox checkpoint gc (tolerant)
    description: >-
      `apply` is $input.applyMerged — a dry-run plan again when false. On
      apply the engine re-plans and re-classifies every ref immediately
      before deleting it, so a stale plan never deletes changed work.
      Skipped when the checkpoint plan failed.
    over: $steps.gcPlanStatus.checkpointTargets
    onError: collect
    steps:
      - id: checkpointGcApplyCall
        kind: tool
        tool: sandbox_checkpoint_gc
        timeout_ms: 570000
        inputs:
          repoRoot: $input.repoRoot
          workspaceSlug: $input.workspaceSlug
          apply: $input.applyMerged
          wait: true

  - id: checkpointGcApply
    kind: transform
    name: Checkpoint gc apply result, or the reason it failed / was skipped
    description: Entry-based - see entry.mjs's tolerantOutcome.

  - id: approvalScript
    kind: transform
    name: Write the operator approval script of the human decision queue
    description: >-
      Entry-based - see entry.mjs's writeOperatorApprovalScript. Writes
      ~/.agentproto/branch-gc/<repo>/approve-<date>.sh; approves nothing.

  - id: runHealth
    kind: transform
    name: Probe outcome and share of empty reviewer turns
    description: Entry-based - see entry.mjs's computeRunHealth.

  - id: leftoverQuestions
    kind: transform
    name: What only a person can settle
    description: Entry-based - see entry.mjs's leftoverQuestions.

  - id: partFailures
    kind: transform
    name: Parts that failed or were skipped, and why
    description: Entry-based - listed at the top of the report and in the run output.

  - id: diskSpace
    kind: transform
    name: Check free disk space before saturation
    description: >-
      Entry-based — computes free space on the volumes holding the repo and
      its plan worktrees against `lowDiskFreeGb` (input > config, default 20
      GiB). A low reading is named at the top of the report and triggers the
      existing notify step.

  - id: report
    kind: transform
    name: Build the markdown summary
    description: Entry-based — see entry.mjs's buildReport.

  - id: notifyPlan
    kind: transform
    name: Resolve the provider-agnostic notification target
    description: >-
      Entry-based — turns the `notify` input into a `transmit_message` call
      (`provider`, `alias`, `source`, `contact_ref`, `text`), defaulting the
      provider to `telegram` and accepting `channel` as a legacy alias of it.
      The engine does not apply `inputs.*.default`, so the fallback lives in
      entry.mjs.

  - id: shouldNotify
    kind: transform
    name: Decide whether there's anything worth notifying about
    description: >-
      Entry-based — true only when `notify` is set AND there's a
      reclaimable ref or a review candidate. A clean plan-only sweep
      shouldn't page anyone.

  - id: maybeNotify
    kind: branch
    name: Notify only when shouldNotify is true
    branches:
      - when: $steps.shouldNotify
        next: notify
    default: skip-notify
    join: reportFinal

  - id: notify
    kind: map
    name: Send the operator notification
    description: >-
      One `transmit_message` send (provider-agnostic; `bind: false` so no
      session is needed). `onError: "collect"` makes the send best-effort: an
      unconfigured provider is reported as skipped, never fatal.
    over: $steps.notifyPlan.targets
    parallelism: 1
    onError: collect
    steps:
      - id: notifySend
        kind: tool
        tool: transmit_message
        inputs:
          provider: $steps.notifyPlan.provider
          alias: $steps.notifyPlan.alias
          source: $steps.notifyPlan.source
          contact_ref: $steps.notifyPlan.contactRef
          text: $steps.notifyPlan.text
          bind: false

  - id: skip-notify
    kind: gate
    name: No notification requested
    command: "true"

  - id: reportFinal
    kind: transform
    name: Append the notification outcome to the report
    description: >-
      Entry-based — appends `notify skipped: <reason>` when the send was
      rejected (unconfigured provider, missing alias, unapproved template).

  - id: maybeFail
    kind: branch
    name: End the run failed when the reviewer could not run
    branches:
      - when: $steps.runHealth.failed
        next: failRun
    default: runHealthy
    join: runSettled

  - id: failRun
    kind: gate
    name: Fail the run (after the alert went out)
    command: sh
    args:
      - -c
      - 'printf "%s\n" "repo-maintenance maintain FAILED: $0" >&2; exit 1'
      - $steps.runHealth.summary

  - id: runHealthy
    kind: gate
    name: Reviewer healthy
    command: "true"

  - id: runSettled
    kind: transform
    name: Run settled
    description: Entry-based - the final report.

result:
  report: $steps.reportFinal
  diskSpace: $steps.diskSpace
  gaps: $steps.gaps
  runHealth: $steps.runHealth
  salvage: $steps.salvageFollowUp
  leftovers: $steps.leftoverResolve
  leftoverQuestions: $steps.leftoverQuestions
  review: $steps.review
  verdictRecords: $steps.verdictRecords
  applyMerged: $input.applyMerged
  applyReviewed: $input.applyReviewed
  requireOperatorBelowGuard: $input.requireOperatorBelowGuard
  branchGcApply: $steps.branchGcApply
  worktreeGcApply: $steps.worktreeGcApply
  checkpointGcApply: $steps.checkpointGcApply
  failures: $steps.partFailures
---

# Repo Maintenance — `maintain` workflow

`worktree_gc` + `branch_gc` + `sandbox_checkpoint_gc` plan → fan a reviewer
agent out over every unmerged branch (small model for a small residual, large
model otherwise) → verify every candidate got a verdict → optionally apply
(reclaim-class only) → markdown report, plus an operator notification when
`notify` is set.

Entry-based (`entry.mjs`) for one reason: `review`'s per-candidate `model`
selector is a real run-time function, which only the entry-loader path can
carry (see the description above and entry.mjs's own docblock).

## Partial failures and restarts

The branch and checkpoint plans, and the verify/apply calls that depend on
them, run as the only item of a collecting map: when one fails (a refused
`ls-remote origin`, a repo whose base does not resolve), the worktree gc and
the report still run, the dependent calls are skipped, and the report opens
with a "Partial failures" section naming each failed part and its error (also
in the run output's `failures`, and the notification goes out).

The entry sets `resumeOnRestart: true`: a run a daemon restart interrupts is
retried at the next boot (`workflow_retry` semantics: completed steps replay
from the run's journal, the interrupted one onward runs again). Every plan is
a dry run, and every apply re-classifies each entry right before touching it,
so a replayed plan never deletes from stale state.

## Review worktrees

Reviewers never run in the live checkout. Each review item creates a
disposable DETACHED worktree of the tip under review under the OS tmp dir
(`branch_gc_review_worktree`, which refuses any other location) and removes
it when the item ends; `reviewCleanup` removes them all after the map, and
entry.mjs's `finally` block removes them once more on failure or cancel — a
`finally` step always runs.

A review worktree sits outside every app zone, so a reviewer spawned there
gets two extra READ-ONLY zones for its own session: the worktree and the
repo's git dir (`git log/show/diff` read the object store). Both are checked
against git's own worktree back-pointer first, and both are read-only, so a
reviewer still cannot stash, checkout or commit in the shared repo.

## Reviewer evidence

Each candidate carries the PR state (`open`, `merged`, `closed-unmerged`,
`none`, or `unknown` when the forge gave no answer) with its PR number, and
the `git cherry` summary (commits with no patch-equivalent on base). For a
worktree-held branch the PR state comes from the matching `worktree_gc` entry
(`partial` is read as merged with extra commits). For any other branch it is
the merged PR whose head is the tip (`mergedPr`) when there is one, else
branch_gc's `headPr`: the PR found for the branch NAME in the forge's bulk
open, merged and closed-unmerged lists (no per-branch call). A `merged` PR
found by name is printed `merged #N (by branch name)`: a PR from that name
merged, not necessarily this tip. `none` needs all three lists read in full;
a list the forge could not serve, or one that hit the 1000-PR cap (and may be
cut off), leaves a branch it does not list `unknown`. The cherry summary is read from the branch_gc entry's `cherry: { total, unmatched }`
and is `unavailable` when branch_gc does not expose it. The report prints one
line per verdict: branch, PR state, cherry summary and the reviewer's one-line
reason (stored `gate.reason`, else `triage.reason`). Each "Human decision
queue" row carries the same evidence: the tip's names and sha, line coverage
and the guard's refusal, the stored verdict (`superseded`, `obsolete`, ...),
the PR state and the reviewer's reason, so approving needs no
cross-referencing. Under the rows the report prints ONE ready-to-run shell
script, also written to `~/.agentproto/branch-gc/<repo>/approve-<date>.sh`
(`$AGENTPROTO_HOME` when set): it first writes and verifies a `git bundle`
of every queued ref minus base (`<refs> ^origin/main`), then runs one
`agentproto branch gc approve <full sha>` per tip with its line coverage in
a comment, so deleting the line of a tip you do not approve keeps it valid.
Only an operator can run it: the approve route answers an agent session
with HTTP 403, on purpose. Without `applyReviewed` the queue lists the
agreed verdicts under the guard from the plan, so a dry run ends in the
same script. The
"Worktrees" header says `mode: apply` with the apply outcome tally when
`worktree_gc` applied, else `mode: plan`.

## Applying agreed verdicts

Recording a verdict via `branch_gc_verdict` never reclaims a branch by
itself. An opt-in `applyReviewed: true` (only meaningful together with
`applyMerged: true`) runs `branchGcApply` with `includeReviewed: true`, so a
`review`-class branch whose stored verdict agreed for the SAME tip can be
reclaimed. `branch_gc` itself still enforces the deterministic line-coverage
guard (default 95%): an approval below it is refused (`refused-guard`) and
the branch stays, unless the verified-pr pass proves it deterministically:
a `superseded` verdict that cites a PR (`landedIn`, else `#N` in the gate's
reason/evidence) the forge confirms merged into base, with every file of
uncovered lines touched by that PR, a consumed `.changeset/*.md`, or a path
base deleted or moved after that PR merged. The report lists those in "Auto-passed by verified-pr"
(branch, PR, why) and keeps only real refusals in the human decision queue,
each with the reason the pass refused it. `requireOperatorBelowGuard: true`
turns the pass off.

## Re-reviewing uncited superseded verdicts

Verdicts recorded before `landedIn` existed often cite no PR, so the
verified-pr pass refuses them ("no PR cited") and, since a tip with a stored
verdict is not reviewed again, they would sit in the decision queue forever.
With `rereviewUncited` (default true) the review queue re-reviews such a tip
ONCE: its stored verdict says `superseded` in triage and gate, the gate
agreed, no operator approved it, it cites no PR (the plan entry's
`verdict.citedPrs`, computed by branch_gc's own `citedPrsOf`), and its line
coverage is under the plan's `minLineCoverage`. The prompt says why: find
the merged PR that landed the work and cite it in `landedIn` (and `#<pr>` in
gate.reason), or change the verdict when no such PR exists. The reviewer
records through `branch_gc_verdict` as usual, which replaces the stored
verdict.

Once per tip: the verdict store stamps `revision` on a record that replaced
an earlier verdict for the same tip, and a verdict with a `revision` is never
picked, so a re-review that again cites no PR stays in the decision queue
instead of being re-reviewed every run. The same `revision` is how the
missing-verdict check (and `gaps`) tell a re-review that recorded nothing
from one that did. Ordering is the simplest rule that never starves new
work: every unreviewed tip first, then the re-reviews, both newest first,
all under one `maxReviews`. A name that still has an unreviewed tip is
reviewed for that tip only; its re-review waits for a later run. The Review
section of the report says how many tips were re-reviewed, out of how many
queued, and why. `requireOperatorBelowGuard: true` turns re-reviews off (a
cited PR only helps through the verified-pr pass), and so does
`rereviewUncited: false`.

The same opt-in covers reviewed held worktrees: `worktreeGcApply` removes
each agreed one's worktree (never its branch) after re-checking it, so the
branch reaches `branchGcApply` unheld and is judged by the same guard, with
the same restore log. Without `applyReviewed` the report prints
`agentproto worktree rm <path> --keep-branch` instead; a bare
`agentproto worktree rm` would also delete the branch, outside the guard.
Default false — see the app README,
"Applying agreed verdicts".

## Enabling

The `notify` step delivers through the daemon's provider-agnostic outbound
primitive, `transmit_message`, with `bind: false` so it needs no session. Set
the `notify` input to choose where the report goes:

```yaml
# Telegram (default): the daemon's own bot token, set with telegram_bot_token_set
notify:
  provider: telegram
  address: "<telegram chat id>"

# agentpush (imported MCP): alias is required; source is the agentpush channel
notify:
  provider: agentpush
  alias: "<imported MCP alias>"
  address: "<recipient contact_ref>"
  source: "<agentpush channel>"
```

`provider` defaults to `telegram`; only `telegram` and `agentpush` are
implemented by `sendOutbound` today (whatsapp, slack, generic and native are
declared in the tool schema but return `unsupported_provider`, so they are not
advertised here). `provider: telegram` uses the daemon's own bot token
(`telegram_bot_token_set`) and ignores `source`; `provider: agentpush` needs
`alias`, `source` (the agentpush channel) and `address` (the recipient
`contact_ref`).

The legacy `channel` field used to name the agentpush destination channel:
`channel: telegram` or `channel: agentpush` now names the provider, while any
other channel value still means agentpush with that value as `source`. An
agentpush send with no channel is skipped with a reason, never sent with the
recipient standing in for the channel.

No `bash` allowlist entry and no `AGENTPUSH_API_KEY` are needed. A provider
that is not configured on the daemon (no bot token, no imported alias for the
named alias) does not fail the run: the report ends with
`notify skipped: <reason>`.

## Failing loud

The nightly run of 2026-11-16 failed 28 of 28 reviewer turns ("empty turn,
commonly an auth failure or an invalid model id") and still ended `done` and
posted a normal report. Two checks now stop that:

- **Pre-flight probe** (`probeReviewer`, default true): before the fan-out, one
  trivial turn per model role the queue needs (`review.small`, `review.large`),
  on the same model, adapter and billing profile as the real turns. A failing
  probe empties `reviewCandidates` (nothing is reviewed) and fails the run.
- **Empty-turn share** (`maxEmptyTurnShare`, default 0.5): when MORE than this
  share of the reviewer turns that started ended with an empty turn, the run
  fails.

Either way the report starts with `RUN FAILED` and names the model role, model,
adapter and profile behind the empty turns. The operator notification still goes
out (it is an alert, and its text says FAILED, never a success report); then
`maybeFail` ends the run `failed` through a failing gate whose error is the
one-line summary. The run output carries `runHealth`.

## Salvage follow-up

A `salvage` verdict used to wait forever: nothing acts on it, and verdicts are
keyed by tip sha only, so one recorded against an old base is never checked
again. Every distinct salvage tip now ends in a next action, listed in the
report's "Salvage follow-up" section and in the run output's `salvage`:

- `pr-candidate`: the verdict is at most `salvageStaleDays` (default 14) days
  old. The row gives the reviewer's proposed PR title (`triage.prTitle`, else
  the first line of `triage.salvage`, else the tip's commit subject), whether
  the tip merges cleanly into base (`clean`, `conflict` or `unknown`, from the
  plan's own `git merge-tree --write-tree` run) and how many commits base gained
  since the verdict. Under the rows, one `gh pr create` command per candidate
  (pushing a local-only branch first; none when a PR from that branch is
  already open).
- `stale-salvage`: the verdict is older than `salvageStaleDays` (or undated).
  Its row says `re-review or abandon` with the verdict's age.

Re-review: with `rereviewSalvage` (default true) a salvage tip is re-reviewed,
once, when base gained more than `salvageRereviewMoved` (default 100) commits
since the verdict was recorded (`verdict.baseMoved`, from branch_gc:
`git rev-list --count --since=<recordedAt> base`). It follows the same queue
rules as the uncited re-review: after every unreviewed tip, under `maxReviews`.
The new verdict replaces the old one and restarts its clock.

The workflow deletes nothing for a salvage tip and opens no PR by default.
With `maintain.salvage.openDraftPrs: true` in the daemon config (or the
`openDraftPrs` input) it opens each pushed `pr-candidate` with no open PR as
a draft PR and puts the url, or the refusal, on its row.

### Leftovers

A review alone leaves work where it was: a dirty worktree is never reviewed, a
detached one has no branch to judge, and a `salvage` verdict only prints a
command. With `applyMerged: true` and `resolveLeftovers: true` the run settles
them, using `worktree_gc`'s `leftovers`:

- an idle worktree with uncommitted changes or a detached HEAD is committed on
  its branch (`leftover/<worktree>-<sha>` when it had none), locally, dated at
  its last change. The next run reviews that tip like any other;
- a `salvage` tip is pushed when needed, opened as a draft PR (at most
  `maxDraftPrs` per run, default 5), and its worktree removed. The branch stays.

"Idle" means no live session, no installed app in it, and no file or commit
newer than the wait below, counted from the last change or the end of the last
agent session, whichever is later:

| How the last agent session in the worktree ended | Wait |
| --- | --- |
| marked completed | 1 h |
| stopped, and its parent session is closed or it had none | 6 h |
| stopped, but its parent session is still open or unknown | 24 h |
| cut mid-turn, daemon restart, idle reap, crash, usage cap, any other reason | 24 h |
| no agent session known for the worktree | 48 h |

A repo's `gc.minIdleHours` replaces the whole table, on file and commit age
alone. Refused, with nothing
changed: a possible secret (file name or content, every outgoing commit
included), an unpushed tip when the repo is public, a PR closed without merging,
an unfinished merge or rebase, a nested repo, a changed submodule, work present only in the index, very large
files, a remote branch with other commits, a push the repo's own hooks reject.

The report's "Leftovers" section counts what was settled and what waits, then
lists once, under "Needs your answer", what only a person can decide: those
refusals, the verdicts that settle nothing (`unclear`, `in-progress`, a deletion
the gate did not back), and the approval queue.
