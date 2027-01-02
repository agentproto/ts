// Runtime source of truth for WORKFLOW.md's step graph (mirrors
// `@agentproto/worktree`'s routines/worktree-gc-notify/entry.mjs pattern) —
// the frontmatter mirrors this by id+kind for governance (`reconcileEntry`
// only checks the top-level id/kind sequence, never nested step bodies).
//
// This has to be entry-based for ONE reason: the `review` map step's
// per-candidate `model` selector picks the small vs large reviewer model from `item
// .residualFileCount` at RUN time. `@agentproto/workflow`'s `defineWorkflow`
// (the pure-.md / TS-authored path) hard-rejects a non-string `model` on a
// `kind:"agent"` step — "a run-time selector is only available on the
// TS-authored runtime step" — and a plain WORKFLOW.md frontmatter can't hold
// a JS function at all (YAML has no function literal). The `entry:` loader
// path is the one place a real Selector function survives: `loadWorkflowHandle`
// returns this module's default export UNVALIDATED by `defineWorkflow`,
// then `compileWorkflow` passes an agent step's function-valued `prompt`
// (and, since `compileAgentStep` never type-checks `model`, its `model` too)
// straight through.

import { chmodSync, mkdirSync, statfsSync, statSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"

// The reviewer models are model ROLES, not ids here: the `modelRoles` step
// (the daemon's `model_roles` tool) resolves `review.small` / `review.large`
// at run time — explicit input > repo agentproto.json `models` > daemon
// config `models` > preset (`reviewPreset`, else the daemon's
// `modelRolePreset`) > built-in default. The one precedence + default table
// and the presets are packages/runtime/src/model-roles.ts; nothing below
// hard-codes a model id.
const ROLE_REVIEW_SMALL = "review.small"
const ROLE_REVIEW_LARGE = "review.large"

/** The model for `role`: the run's explicit input (kept ahead of the tool as a
 *  belt-and-braces — the tool folds the same input in as its top layer) or
 *  the `modelRoles` step's resolution. Undefined leaves the agent's own
 *  AGENT.md `model` in charge. */
export function reviewModel(b, role) {
  const explicit = role === ROLE_REVIEW_SMALL ? b.input?.reviewModelSmall : b.input?.reviewModelLarge
  return explicit || b.steps?.modelRoles?.models?.[role] || undefined
}
/** The adapter `role`'s model requires (an `opencode-go/…` id only runs on
 *  opencode), as resolved by the `modelRoles` step — which folds the explicit
 *  input in too, so it always describes the model {@link reviewModel} picks.
 *  Undefined keeps the reviewer AGENT.md's own adapter. */
export function reviewAdapter(b, role) {
  return b.steps?.modelRoles?.adapters?.[role] || undefined
}
/** Named billing profile for `role` (e.g. `my-profile`), as the
 *  `modelRoles` step resolved it. Passed to the reviewer spawn as
 *  `access.profileRef`, so the reviewer bills that profile instead of the
 *  daemon's ambient credential. Undefined leaves the spawn's own default. */
export function reviewAccess(b, role) {
  const profile = b.steps?.modelRoles?.profiles?.[role]
  return profile ? { profileRef: profile } : undefined
}
/** Gateway/router `role`'s model should reach (e.g. `openrouter`), as the
 *  `modelRoles` step resolved it. Undefined keeps the model id's own route. */
export function reviewRoute(b, role) {
  return b.steps?.modelRoles?.routes?.[role] || undefined
}
/** Small model for a residual of 3 files or fewer, large otherwise. */
function reviewRoleOfCount(residualFileCount) {
  return (residualFileCount ?? 0) <= 3 ? ROLE_REVIEW_SMALL : ROLE_REVIEW_LARGE
}
function reviewRole(b) {
  return reviewRoleOfCount(b.item?.residualFileCount)
}

/** The run is marked `failed` when MORE than this share of the reviewer turns
 *  it started ended with an empty turn (`maxEmptyTurnShare`). The turns of the
 *  2026-11-16 nightly run failed 28 of 28 and the run still ended `done`. */
export const DEFAULT_MAX_EMPTY_TURN_SHARE = 0.5

/** A rejected reviewer turn that produced nothing: the adapter's own text is
 *  "empty turn, commonly an auth failure or an invalid model id". */
export function isEmptyTurnError(error) {
  return /\bempty turn\b/i.test(String(error ?? ""))
}

/** Where the probe turn runs: it reads nothing. NOT the bare OS tmp dir — that
 *  is outside the app boundary and the spawn was refused (`app_boundary_cwd_outside`).
 *  This empty leaf under the review root must match `reviewProbeDir()` in
 *  `@agentproto/runtime` (review-worktree.ts), which creates it and allows it. */
const PROBE_CWD = join(tmpdir(), "agentproto-maintain-review", ".probe")
const PROBE_PROMPT = "Pre-flight check of the review model. Reply with the single word OK. Do not call any tool."

/** One probe target per model role the queue will use: `{ role, model,
 *  adapter, profile, route, cwd }`. Empty when there is nothing to review or
 *  `probeReviewer` is false. */
export function reviewProbeTargets(b) {
  if (b.input?.probeReviewer === false) return []
  const roles = new Set((b.steps?.reviewCandidatesPlanned ?? []).map(c => reviewRoleOfCount(c.residualFileCount)))
  return [ROLE_REVIEW_SMALL, ROLE_REVIEW_LARGE]
    .filter(role => roles.has(role))
    .map(role => ({
      role,
      model: reviewModel(b, role) ?? null,
      adapter: reviewAdapter(b, role) ?? null,
      profile: b.steps?.modelRoles?.profiles?.[role] ?? null,
      route: reviewRoute(b, role) ?? null,
      cwd: PROBE_CWD,
    }))
}

/** How the pre-flight probe went: `{ failed, failures: [{ role, model, adapter, profile, error }] }`. */
export function reviewProbeHealth(b) {
  const targets = b.steps?.reviewProbeTargets ?? []
  const results = Array.isArray(b.steps?.reviewProbe?.results) ? b.steps.reviewProbe.results : []
  const failures = []
  for (const r of results) {
    if (r?.status !== "rejected") continue
    const t = targets[r.index] ?? {}
    failures.push({ role: t.role ?? "?", model: t.model ?? null, adapter: t.adapter ?? null, profile: t.profile ?? null, error: String(r.error ?? "") })
  }
  return { failed: failures.length > 0, failures }
}

/** The candidates the review map runs on: none once the probe failed (the
 *  run aborts early instead of burning one failing turn per candidate). */
export function reviewCandidatesToRun(b) {
  return b.steps?.reviewProbeHealth?.failed === true ? [] : (b.steps?.reviewCandidatesPlanned ?? [])
}

/** Is the run healthy? Fails it (`failed: true`) when the probe failed or when
 *  more than `maxEmptyTurnShare` (default 0.5) of the reviewer turns that were
 *  started ended with an empty turn. Names the model role, model, adapter and
 *  billing profile behind each failing turn so the fix is "re-auth this
 *  profile", not "read 28 stack traces". */
export function computeRunHealth(b) {
  const threshold =
    typeof b.input?.maxEmptyTurnShare === "number" && b.input.maxEmptyTurnShare >= 0 && b.input.maxEmptyTurnShare <= 1
      ? b.input.maxEmptyTurnShare
      : DEFAULT_MAX_EMPTY_TURN_SHARE
  const candidates = b.steps?.reviewCandidates ?? []
  const results = Array.isArray(b.steps?.review?.results) ? b.steps.review.results : []
  const byRole = new Map()
  let started = 0
  let empty = 0
  for (const r of results) {
    if (r?.status === "skipped") continue
    started++
    const role = reviewRoleOfCount(candidates[r.index]?.residualFileCount)
    const slot = byRole.get(role) ?? { role, started: 0, empty: 0 }
    slot.started++
    if (r?.status === "rejected" && isEmptyTurnError(r.error)) {
      empty++
      slot.empty++
    }
    byRole.set(role, slot)
  }
  const roles = [...byRole.values()]
    .filter(x => x.empty > 0)
    .map(x => ({
      ...x,
      model: reviewModel(b, x.role) ?? null,
      adapter: reviewAdapter(b, x.role) ?? null,
      profile: b.steps?.modelRoles?.profiles?.[x.role] ?? null,
    }))
  const probe = b.steps?.reviewProbeHealth ?? { failed: false, failures: [] }
  const share = started > 0 ? empty / started : 0
  const emptyTurnsFailed = started > 0 && share > threshold
  return {
    failed: probe.failed === true || emptyTurnsFailed,
    probeFailed: probe.failed === true,
    probeFailures: probe.failures ?? [],
    emptyTurnsFailed,
    started,
    empty,
    share,
    threshold,
    roles,
    summary: runHealthSummary({ probeFailed: probe.failed === true, probeFailures: probe.failures ?? [], emptyTurnsFailed, empty, started, roles }),
  }
}

/** One line for the failed run's error: which role/model/profile, how many turns. */
function runHealthSummary(h) {
  const parts = []
  if (h.probeFailed) parts.push(`pre-flight probe failed for ${h.probeFailures.map(f => `${f.role} (${describeModel(f)})`).join("; ")}`)
  if (h.emptyTurnsFailed) parts.push(`${h.empty} of ${h.started} reviewer turns empty: ${h.roles.map(r => `${r.role} (${describeModel(r)})`).join("; ")}`)
  return parts.join(" | ")
}

const describeModel = x =>
  `model ${x.model ?? "(agent default)"}, adapter ${x.adapter ?? "(agent default)"}, profile ${x.profile ?? "(ambient credential)"}`

const SHADOW_SOURCE_LABEL = {
  workspace: "the repo's agentproto.json `models`",
  daemon: "the daemon config `models`",
}

/** Report lines for a requested `reviewPreset` that a repo or daemon pin
 *  masked (the `modelRoles` step's `presetShadowed`): role, the model kept,
 *  where it came from, and what the preset would have used. No lines when
 *  the preset applied everywhere (or none was asked for). */
export function presetShadowedLines(modelRoles) {
  const shadowed = Array.isArray(modelRoles?.presetShadowed) ? modelRoles.presetShadowed : []
  if (shadowed.length === 0) return []
  const lines = [
    `**Reviewer preset \`${shadowed[0].preset}\` masked for ${shadowed.length} role(s)** by a pinned model ` +
      "(a pin wins over a preset; override per run with `reviewModelSmall`/`reviewModelLarge`, `maintain_run` `models`, " +
      "or `agentproto maintain --review-model-small/--review-model-large`):",
  ]
  for (const x of shadowed) {
    lines.push(
      `- \`${x.role}\`: kept \`${x.model}\`${x.profile ? ` (profile \`${x.profile}\`)` : ""} from ` +
        `${SHADOW_SOURCE_LABEL[x.source] ?? x.source} (source \`${x.source}\`), not the preset's \`${x.presetModel}\``,
    )
  }
  lines.push("")
  return lines
}

/** The loud report header of a failed run (no lines for a healthy one). */
export function runHealthLines(health) {
  if (!health?.failed) return []
  const lines = ["**RUN FAILED: the reviewer could not run, so this report is NOT a success.**"]
  if (health.probeFailed) {
    lines.push("- pre-flight probe failed; no candidate was reviewed (aborted early). Fix the credential or model, then re-run:")
    for (const f of health.probeFailures) lines.push(`  - role \`${f.role}\`: ${describeModel(f)}: ${f.error.length > 300 ? `${f.error.slice(0, 300)}…` : f.error}`)
  }
  if (health.emptyTurnsFailed) {
    lines.push(
      `- ${health.empty} of ${health.started} reviewer turns ended with an empty turn (${Math.round(health.share * 100)}%, limit ${Math.round(health.threshold * 100)}%): ` +
        "commonly an auth failure or an invalid model id. By model role:",
    )
    for (const r of health.roles) lines.push(`  - role \`${r.role}\`: ${r.empty} of ${r.started} turns empty - ${describeModel(r)}`)
  }
  lines.push("")
  return lines
}
/** Reviews per run — 500+ candidates in one run is hours of agent turns;
 *  daily runs walk the backlog instead (a reviewed tip is skipped next time). */
const DEFAULT_MAX_REVIEWS = 40
/** Longest name list the markdown report inlines; the full lists are in the
 *  run output (`gaps`, …). */
const REPORT_LIST_CAP = 20
/** A worktree-held branch is reviewed only once its tip is this old — the
 *  same floor as branch_gc's `minAgeDays` default for `review`. */
const HELD_WORKTREE_MIN_AGE_DAYS = 3

const REVIEWER_REF = "@agentproto/repo-maintenance-reviewer"

/** Where review worktrees live — must match `reviewWorktreeRoot()` in
 *  `@agentproto/runtime` (review-worktree.ts), which refuses any other path. */
const REVIEW_WORKTREE_ROOT = join(tmpdir(), "agentproto-maintain-review")

/** Every reviewer works in its OWN disposable detached worktree of the tip
 *  under review (`item.reviewWorktree`), never in the live checkout. A
 *  reviewer once ran `git stash && git checkout <old branch>` in the user's
 *  main checkout — stashing their WIP and deleting the directory every later
 *  reviewer was spawned in. In its own worktree a checkout or reset harms
 *  nothing; the worktree is removed when the item ends, again right after
 *  the review map, and once more in `finally` (failure / cancel). */
const REVIEWER_CWD = "$item.reviewWorktree"

/** `<root>/<repoName>-<tip sha>` — deterministic per item, so every step of
 *  an item (and the cleanup) names the same path without sharing state. */
function reviewWorktreePath(repoName, sha) {
  return join(REVIEW_WORKTREE_ROOT, `${String(repoName ?? "repo").replace(/[^A-Za-z0-9._-]/g, "_")}-${sha}`)
}

const REVIEW_WORKTREE = (id, action) => ({
  id,
  kind: "tool",
  tool: "branch_gc_review_worktree",
  inputs:
    action === "add"
      ? { repoRoot: "$steps.branchGcPlan.plan.repoRoot", action: "add", path: "$item.reviewWorktree", sha: "$item.sha" }
      : { repoRoot: "$steps.branchGcPlan.plan.repoRoot", action: "remove", paths: ["$item.reviewWorktree"] },
})

const REVIEW_PROMPT =
  "Review the {{item.kind}} branch `{{item.name}}` (tip {{item.sha}}) in the repo at " +
  "{{item.reviewWorktree}}. It is unmerged relative to base " +
  "{{steps.branchGcPlan.plan.base}} (base sha {{item.base}})" +
  "{{#item.compareBase}}, compare base {{item.compareBase}} (pre-rewrite history — commit " +
  "shas from that history do not exist on the current base; compare CONTENT, not shas){{/item.compareBase}}. " +
  "\n\nCoverage already proved what's in base by content: {{item.coverage}}. The residual files " +
  "NOT provably in base are: {{item.residualFiles}}. Line coverage of what this tip adds to those " +
  "files ({ added, inBase, pct, missing: up to 12 added lines NOT verbatim in base's same path }): " +
  "{{item.lineCoverage}} — \"base has the file\" is not evidence; account for the missing lines. " +
  "`gate.agree` is your HONEST judgement about whether deleting this tip loses anything of value — " +
  "do NOT lower it because lineCoverage is under minLineCoverage. `branch_gc` applies that guard " +
  "deterministically after you: an honest agreement it refuses becomes a human decision queue item, " +
  "and self-censoring would make \"safe but guard-blocked\" indistinguishable from \"not safe\". " +
  "Merge base: {{item.mergeBase}}. Merged tree " +
  "(the tree base would have if this branch merged cleanly, or null when the merge conflicts): " +
  "{{#item.mergedTree}}{{item.mergedTree}}{{/item.mergedTree}}{{^item.mergedTree}}null{{/item.mergedTree}}. Ahead {{item.ahead}}, behind {{item.behind}}. Push state: {{item.pushed}}. " +
  "Refs of this branch (across its tips): {{item.refs}}." +
  "\n\nForge and patch evidence (the PR is read from the plan, never guessed). PR state: {{item.prSummary}}. " +
  "git cherry: {{item.cherrySummary}}. How to weigh it: a closed-unmerged PR is a strong signal the work " +
  "was abandoned or superseded, but not proof - still account for the residual files and cite what you " +
  "checked. An open PR is live work: never agree to delete it (record triage in-progress or unclear, no " +
  "gate.agree). A merged PR marked partial landed, but the branch carries commits made after it: judge " +
  "those extra commits. A merged PR marked by branch name merged from this branch's name, but its head is " +
  "not this tip: check what this tip carries beyond it (the work may have been squash-merged). " +
  "PR state none or unknown means no PR was found or the forge was not consulted - " +
  "do not infer one. git cherry counts commits with no patch-equivalent on base (a `+` line of `git cherry " +
  "<base> <tip>`); when it says unavailable, run that read-only command yourself. " +
  "Keep triage.reason (and gate.reason) to ONE line: the maintain report prints it verbatim next to the PR state. " +
  "When your verdict is salvage, also pass triage.prTitle: the one-line title (imperative, under 100 chars) of the PR that " +
  "would land the work worth keeping; the maintain report lists the tip as a PR candidate under that title. " +
  "When your verdict is superseded because a merged PR landed this work, also pass landedIn: [{ pr, commit? }] " +
  "(the PR number(s), and the commit on base when you know it) and cite `#<pr>` in gate.reason: `branch_gc`'s " +
  "verified-pr pass checks that PR with the forge and lets the tip past the line guard when every file with " +
  "uncovered lines is explained by it, a moved/deleted path, or a consumed changeset. Never cite a PR you did not check. " +
  "A superseded verdict with no landedIn can never pass that guard, so look for the PR before you record it: " +
  "`git log <base> --grep '(#' -- <path>` on the residual files shows the squash commit and its PR number, " +
  "and the PR number is also in the squash commit subject." +
  "{{#item.worktree}}\n\nThis branch is checked out in the linked worktree {{item.worktree}} — " +
  "idle (no live session), clean tree, no open PR — which is the only reason branch gc held it. " +
  "Your verdict decides whether that worktree (and the branch) can be removed: agree only when " +
  "everything committed on it is in base or not worth keeping. Never touch that worktree; read " +
  "the branch through its sha like any other.{{/item.worktree}}" +
  "{{#item.otherTips}}\n\nThis branch name has OLDER tip(s) besides {{item.sha}} — " +
  "{{item.otherTips}} (JSON array of { sha, refs }; each sha may carry work the newer tip does " +
  "not). The coverage above describes ONLY the primary tip {{item.sha}}. Inspect EVERY sha " +
  "(git log/show/diff/ls-tree, `git show <sha>:<path>` — they are all commits of this repo) " +
  "before deciding.{{/item.otherTips}}" +
  "{{#item.rereview}}\n\nThis is a RE-REVIEW. {{item.rereview}}{{/item.rereview}}" +
  "\n\n{{item.reviewWorktree}} (your working directory) is a disposable detached worktree made " +
  "for this review alone and deleted afterwards. Read the branch through its sha (git log/show/" +
  "diff/ls-tree, `git show <sha>:<path>` for a file); never checkout, switch, stash, reset or " +
  "modify files — the stash list and refs are shared with every other checkout of this repo." +
  "\n\nRecord your verdict by calling branch_gc_verdict with repoRoot=" +
  "\"{{item.reviewWorktree}}\", name=\"{{item.name}}\", the tip's sha, " +
  "a triage block, and — ONLY when you agree deleting that tip's work loses nothing of value — a " +
  "gate block with agree:true and non-empty evidence. Call branch_gc_verdict exactly once per " +
  "tip: once for {{item.sha}}{{#item.otherTips}}, and once for every sha in {{item.otherTips}}{{/item.otherTips}}, then stop."

const NUDGE_PROMPT =
  "You did not call branch_gc_verdict for every tip of `{{item.name}}` — the store is still " +
  "missing verdicts for: {{item.missingShas}} (tip shas of this branch; " +
  "{{item.sha}} is the primary). Call it now for EACH missing sha, with your verdict: " +
  "repoRoot=\"{{item.reviewWorktree}}\", name=\"{{item.name}}\", that sha, a triage block, and a " +
  "gate block only if you agree deleting that tip's work loses nothing. Do not re-review; " +
  "just record the missing verdicts, then stop."

/** Per-tip store lookups for one review item — `branch_gc_verdict_get` answers
 *  `{ sha, found, missing, record }` without re-running a whole plan. A
 *  branch-name item can carry SEVERAL tips (local + remote twins that
 *  diverged), so the check is a sequential (parallelism 1) inner map over the
 *  item's `allTips` tip objects, one lookup per tip; the map's own result is
 *  the array of those answers. */
const VERDICT_CHECK_MAP = id => ({
  id,
  kind: "map",
  over: "$item.allTips",
  parallelism: 1,
  steps: [
    {
      id: `${id}Get`,
      kind: "tool",
      tool: "branch_gc_verdict_get",
      inputs: { repoRoot: "$steps.branchGcPlan.plan.repoRoot", sha: "$item.sha" },
    },
  ],
})

/** Fold the check map's per-tip answers into the item's verdict state. Reads
 *  `$steps.<checkId>` — safe ONLY here, in the transform that runs IMMEDIATELY
 *  after this item's own check map wrote that slot (no await between write and
 *  read, so a concurrent sibling item cannot interleave) — then parks the
 *  result on `$item` (`verdictMissing`, `missingShas`), which is exclusively
 *  this item's, so the branch/prompt that follow never race a sibling's
 *  overwrite of the shared `$steps` slot. */
const VERDICT_NEEDS = (id, checkId) => ({
  id,
  kind: "transform",
  compute: b => {
    const answers = Array.isArray(b.steps[checkId]) ? b.steps[checkId] : []
    // A re-review tip already HAS a stored verdict: it is missing until a
    // new one replaced it (`revision` stamped by the store).
    const missingShas = answers.filter(r => r?.missing === true || (b.item.rereview && !(r?.record?.revision > 0))).map(r => r.sha)
    b.item.verdictMissing = missingShas.length > 0
    b.item.missingShas = missingShas
    return { missing: missingShas.length > 0, missingShas }
  },
})

/** Linked worktrees whose branch is worth an LLM review: idle (no live
 *  session), clean tree, and no open PR — `path → branch`. branch_gc holds
 *  every branch checked out in a worktree (`holdReason: "worktree"`) and
 *  worktree_gc holds every worktree whose branch isn't provably merged, so
 *  without this an abandoned-but-unmerged worktree is held by both forever.
 *  `worktree_gc`'s dry run never lists the main checkout, so its branch is
 *  never a candidate. A dirty tree is left out: its WIP isn't on the tip a
 *  reviewer reads. */
export function reviewableWorktrees(worktreeGcPlanResult) {
  const out = new Map()
  const entries = Array.isArray(worktreeGcPlanResult?.plan) ? worktreeGcPlanResult.plan : []
  for (const w of entries) {
    if (w?.class !== "hold" || !w.branch || !w.path) continue
    if (w.liveness?.state !== "idle" || treeState(w.tree) !== "clean") continue
    if (w.integration?.state === "open") continue
    out.set(w.path, w.branch)
  }
  return out
}

/** A worktree_gc plan entry's tree state. The daemon's `worktree_gc` tool
 *  flattens it to the bare discriminant (`tree: "clean"`, `toGcPlanEntryView`
 *  in packages/cli/src/commands/worktree.ts); the engine's own `GcPlanEntry`
 *  (and `agentproto worktree gc --json`) carries `{ state, … }`. */
function treeState(tree) {
  return typeof tree === "string" ? tree : tree?.state
}

/** A worktree_gc plan entry's `integration` as the reviewer's PR state:
 *  `{ state: open | merged | closed-unmerged | none, number }`. `partial` is a
 *  merged PR plus commits made after it, so it is `merged` flagged `partial`
 *  (with `aheadBy`). No PR number means no PR: `none`, whatever the state. */
export function normalizePrState(integration) {
  const number = typeof integration?.pr === "number" ? integration.pr : null
  if (number === null) return { state: "none", number: null }
  switch (integration.state) {
    case "open":
    case "merged":
    case "closed-unmerged":
      return { state: integration.state, number }
    case "partial":
      return {
        state: "merged",
        number,
        partial: true,
        ...(typeof integration.aheadBy === "number" ? { aheadBy: integration.aheadBy } : {}),
      }
    default:
      return { state: "none", number: null }
  }
}

/** `closed-unmerged PR #9`, `merged PR #6 (partial: +2 commit(s) made after it)`,
 *  `merged PR #6 (by branch name)`, `none`, or `unknown` (+ ` (PR #n)` when
 *  only a number is known). */
export function formatPrState(pr) {
  const state = pr?.state ?? "unknown"
  if (state === "none" || (state === "unknown" && pr?.number == null)) return state
  if (state === "unknown") return `unknown (PR #${pr.number})`
  const partial = pr.partial ? ` (partial: ${typeof pr.aheadBy === "number" ? `+${pr.aheadBy} ` : ""}commit(s) made after it)` : ""
  const byName = pr.byName && state === "merged" ? " (by branch name)" : ""
  return `${state} PR #${pr.number}${partial}${byName}`
}

/** `git cherry <base> <tip>` summary - `{ total, unmatched }` where `unmatched`
 *  counts the `+` lines (commits with no patch-equivalent on base). branch_gc
 *  computes it internally but does not (yet) put it on the plan entry; absent
 *  stays `unavailable`, never zero. */
export function formatCherry(cherry) {
  if (typeof cherry?.total !== "number" || typeof cherry?.unmatched !== "number") return "unavailable"
  return `${cherry.unmatched} of ${cherry.total} commit(s) have no patch-equivalent on base`
}

/** Report-line form of {@link formatCherry}: `2/5 not patch-equivalent on base`. */
function cherryShort(cherry) {
  if (typeof cherry?.total !== "number" || typeof cherry?.unmatched !== "number") return "unavailable"
  return `${cherry.unmatched}/${cherry.total} not patch-equivalent on base`
}

/** `worktree_gc` plan entry for a worktree path, or undefined. */
function worktreeEntryOf(worktreeGcPlanResult, path) {
  const entries = Array.isArray(worktreeGcPlanResult?.plan) ? worktreeGcPlanResult.plan : []
  return entries.find(w => w?.path === path)
}

/** The PR evidence for a branch_gc entry, best source first: the matching
 *  worktree_gc entry when the branch is worktree-held (`heldPath`); a merged
 *  PR whose head IS the tip (`mergedPr`); the PR branch_gc found for the
 *  branch NAME in the forge's bulk lists (`headPr`: open, merged,
 *  closed-unmerged or none; a `merged` one is flagged `byName`, since it
 *  proves a PR from that name merged, not that this tip landed). Without any
 *  of those it is `unknown` (with `forgePr`'s number when set), never
 *  invented. */
export function prEvidenceOf(e, heldPath, worktreeGcPlanResult) {
  if (heldPath) {
    const w = worktreeEntryOf(worktreeGcPlanResult, heldPath)
    if (w?.integration) return normalizePrState(w.integration)
  }
  if (typeof e?.mergedPr === "number") return { state: "merged", number: e.mergedPr }
  const h = e?.headPr
  if (h?.state === "none") return { state: "none", number: null }
  if ((h?.state === "open" || h?.state === "merged" || h?.state === "closed-unmerged") && typeof h.number === "number") {
    return { state: h.state, number: h.number, ...(h.state === "merged" ? { byName: true } : {}) }
  }
  return { state: "unknown", number: typeof e?.forgePr === "number" ? e.forgePr : null }
}

/** The worktree path a branch_gc entry is held by, when that hold is the only
 *  thing between it and `review`: held for `worktree`, unmerged, old enough,
 *  and the worktree is one {@link reviewableWorktrees} kept. Else null. */
function heldWorktreeOf(e, heldWorktrees) {
  if (e?.class !== "hold" || e.holdReason !== "worktree" || e.status !== "unmerged") return null
  if ((e.ageDays ?? 0) < HELD_WORKTREE_MIN_AGE_DAYS) return null
  return heldWorktrees.get(e.holdDetail) === e.name ? e.holdDetail : null
}

/** One entry per reviewed held worktree (from the verify plan's stored
 *  verdicts): the verdict, the PR state (worktree_gc's integration) and the
 *  cherry summary (when branch_gc exposes it). {@link verdictLine} turns it
 *  into the report line. When the reviewer agreed, the worktree goes (never
 *  its branch): by `worktreeGcApply`'s reviewed tier under `applyReviewed`,
 *  else by the printed `--keep-branch` command. */
export function heldWorktreeVerdicts(branchGcVerifyResult, worktreeGcPlanResult) {
  const held = reviewableWorktrees(worktreeGcPlanResult)
  const byPath = new Map()
  for (const e of branchGcVerifyResult?.plan?.entries ?? []) {
    const path = heldWorktreeOf(e, held)
    if (!path || !e.verdict || byPath.has(path)) continue
    byPath.set(path, {
      name: e.name,
      path,
      sha: e.sha,
      triage: e.verdict.triage,
      agree: e.verdict.agree ?? null,
      pr: prEvidenceOf(e, path, worktreeGcPlanResult),
      cherry: typeof e.cherry?.total === "number" && typeof e.cherry?.unmatched === "number" ? e.cherry : null,
    })
  }
  return [...byPath.values()]
}

/** Paths `worktreeGcApply` may remove as reviewed (`reviewedPaths`): only
 *  with `applyMerged` and `applyReviewed`, and only held worktrees whose
 *  stored verdict agreed and that have no open PR. worktree_gc re-checks every
 *  one at apply time (unchanged tip and index, clean, idle, no open PR, an
 *  agreeing verdict for the exact tip in the store) and removes the worktree
 *  only, keeping the branch: `branchGcApply` runs after it, so the branch is
 *  judged by branch_gc's reviewed rung and line-coverage guard in this run. */
export function reviewedWorktreePaths(b) {
  if (b.input?.applyMerged !== true || b.input?.applyReviewed !== true) return []
  if (b.input?.reviewHeldWorktrees === false) return []
  return heldWorktreeVerdicts(b.steps?.branchGcVerify, b.steps?.worktreeGcPlan)
    .filter(v => v.agree === true && v.pr?.state !== "open")
    .map(v => v.path)
}

/** What `worktreeGcApply` did to a reviewed held worktree, for its report line. */
function reviewedRemovalAction(outcome) {
  if (!outcome) return "not removed: worktree_gc reported no outcome for it"
  switch (outcome.result) {
    case "removed-keep-branch":
      return "worktree removed, branch kept for branch_gc's line-coverage guard"
    case "skipped-stale":
      return `not removed (skipped-stale): ${outcome.reason ?? "changed since the plan"}`
    case "held":
      return `not removed: held${outcome.heldBecause ?? outcome.holdReason ? ` (${outcome.heldBecause ?? outcome.holdReason})` : ""}`
    case "aborted-vanished":
      return "not removed: the worktree was already gone"
    case "failed":
      return `not removed: failed - ${outcome.message ?? "unknown error"}`
    default:
      return `not removed: ${outcome.result}`
  }
}

/** `branch_gc_verdict_get` answers by tip sha, from the `verdictRecords` step
 *  (a tolerant map: `{ results: [{ status, value }] }`, or a bare array). */
export function verdictRecordsBySha(verdictRecordsStep) {
  const items = Array.isArray(verdictRecordsStep)
    ? verdictRecordsStep
    : Array.isArray(verdictRecordsStep?.results)
      ? verdictRecordsStep.results.filter(r => r?.status === "fulfilled").map(r => r.value)
      : []
  const out = new Map()
  for (const a of items) if (a?.record && typeof a.sha === "string") out.set(a.sha, a.record)
  return out
}

/** The reviewer's one-line reason from a stored verdict record
 *  (`branchVerdictSchema`): the second opinion `gate.reason` when there is
 *  one, else `triage.reason`. First line only, cut to 200 chars. */
export function verdictReason(record) {
  const raw = record?.gate?.reason ?? record?.triage?.reason
  const line = String(raw ?? "").split("\n").map(l => l.trim()).find(l => l.length > 0)
  if (!line) return "(none recorded)"
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

/** The ONE report line for a verdict `v` (`{ name, triage, pr, cherry, path?, agree }`):
 *  branch, PR state, cherry summary, the reviewer's reason, then the action.
 *  For an agreed held worktree the action is `opts.outcome` (the
 *  worktreeGcApply outcome) when the run applied reviewed removals
 *  (`opts.applied`), else the command that removes the worktree and KEEPS the
 *  branch: deleting the branch is branch_gc's call, behind its guard. */
export function verdictLine(v, record, opts = {}) {
  const head =
    `- \`${v.name}\` - ${v.triage} - PR: ${formatPrState(v.pr).replace(/ PR #(\d+)/, " #$1")}` +
    ` - cherry: ${cherryShort(v.cherry)} - reason: ${verdictReason(record)}`
  if (!v.path) return head
  // An open PR is live work: never offer its worktree for removal.
  if (v.pr?.state === "open") return `${head} - keep (open PR, ${v.path})`
  if (v.agree !== true) return `${head} - keep (${v.path})`
  if (opts.applied) return `${head} - ${reviewedRemovalAction(opts.outcome)} (${v.path})`
  return (
    `${head} - nothing of value lost: \`agentproto worktree rm ${v.path} --keep-branch\`` +
    " (keeps the branch; branch_gc's line-coverage guard then decides it)"
  )
}

/** Tips whose stored verdict the report needs the record of (for the reason):
 *  every review candidate's tips, the held-worktree verdicts shown and, when
 *  the run applies reviewed verdicts, every tip whose stored verdict agreed
 *  (any of them, reviewed this run or earlier, can land in the human decision
 *  queue when the line guard refuses it); otherwise the agreed verdicts under
 *  the guard ({@link operatorApprovalQueue}). */
export function verdictLookupTips(b) {
  const shas = new Set()
  for (const c of b.steps?.reviewCandidates ?? []) {
    for (const t of c.allTips ?? [{ sha: c.sha }]) shas.add(t.sha)
  }
  if (b.input?.reviewHeldWorktrees !== false) {
    for (const v of heldWorktreeVerdicts(b.steps?.branchGcVerify, b.steps?.worktreeGcPlan)) shas.add(v.sha)
  }
  if (b.input?.applyMerged === true && b.input?.applyReviewed === true) {
    for (const e of b.steps?.branchGcVerify?.plan?.entries ?? []) {
      if (e?.verdict?.agree === true && typeof e.sha === "string") shas.add(e.sha)
    }
  } else {
    // A dry run still lists the agreed verdicts under the guard.
    for (const g of operatorApprovalQueue(b)) if (typeof g.sha === "string") shas.add(g.sha)
  }
  return [...shas].map(sha => ({ sha }))
}

/** The line-coverage guard's default, mirrors `DEFAULT_MIN_LINE_COVERAGE`
 *  (packages/worktree/src/branch-gc.ts) for a plan that does not say. */
const DEFAULT_MIN_LINE_COVERAGE = 95

/** What the reviewer of a re-review is told, after "This is a RE-REVIEW." */
export const REREVIEW_UNCITED_WHY =
  "This tip already has a stored verdict (superseded, gate agreed) that cites no PR: no landedIn, " +
  "and no #N in gate.reason or gate.evidence. Its line coverage is under branch_gc's guard, so only " +
  "the verified-pr pass can reclaim it, and that pass needs a cited PR the forge confirms merged. " +
  "Find the merged PR that landed this work and cite it: pass landedIn: [{ pr, commit? }] and name " +
  "`#<pr>` in gate.reason. If no merged PR landed it, change the verdict to what the evidence " +
  "supports instead of repeating superseded. Your verdict replaces the stored one; this tip is " +
  "re-reviewed only once."

/** Does plan entry `e` carry a verdict the queue re-reviews once
 *  (`rereviewUncited`)? Its stored verdict says superseded in triage AND gate,
 *  the gate agreed, it cites no PR (`citedPrs`, computed by branch_gc's own
 *  `citedPrsOf`), no operator approved it, it never replaced an earlier
 *  verdict (`revision`, stamped by the store, so a re-review that again cites
 *  nothing is not picked again), and its line coverage is under the plan's
 *  guard (`lineCoverageGuard`: no coverage means no refusal). An entry from an
 *  engine that does not report `citedPrs` never qualifies. */
export function needsUncitedRereview(e, plan) {
  const v = e?.verdict
  if (!v || v.agree !== true || v.operator) return false
  if (v.triage !== "superseded" || v.gateVerdict !== "superseded") return false
  if (!Array.isArray(v.citedPrs) || v.citedPrs.length > 0) return false
  if (typeof v.revision === "number" && v.revision > 0) return false
  const min = typeof plan?.minLineCoverage === "number" ? plan.minLineCoverage : DEFAULT_MIN_LINE_COVERAGE
  return typeof e.lineCoverage?.pct === "number" && e.lineCoverage.pct < min
}

/** A `salvage` verdict older than this many days is reported as `stale-salvage`
 *  (`salvageStaleDays`): nobody acted on it. */
export const DEFAULT_SALVAGE_STALE_DAYS = 14
/** A `salvage` verdict is re-reviewed once base gained more than this many
 *  commits since it was recorded (`salvageRereviewMoved`): verdicts are keyed
 *  by tip sha only, so otherwise a verdict made against an old base is never
 *  checked again. */
export const DEFAULT_SALVAGE_REREVIEW_MOVED = 100

/** What the reviewer of a salvage re-review is told, after "This is a RE-REVIEW." */
export function rereviewSalvageWhy(baseMoved) {
  return (
    `This tip's stored verdict is salvage, but base gained ${baseMoved} commits since it was recorded. ` +
    "Check again what base already has: record superseded or obsolete (with landedIn when a merged PR landed it) " +
    "when the work is no longer missing, else keep salvage and name what is still unlanded. " +
    "For salvage also give triage.prTitle: the one-line title of the PR that would land the work worth keeping. " +
    "Your verdict replaces the stored one."
  )
}

/** The salvage re-review reason for plan entry `e`, or null: a stored
 *  `salvage` verdict whose base moved more than `moved` commits since it was
 *  recorded (`verdict.baseMoved`, stamped by branch_gc). An engine that does
 *  not report `baseMoved` never qualifies. */
export function salvageRereviewReason(e, moved = DEFAULT_SALVAGE_REREVIEW_MOVED) {
  const v = e?.verdict
  if (!v || v.triage !== "salvage" || v.operator) return null
  return typeof v.baseMoved === "number" && v.baseMoved > moved ? rereviewSalvageWhy(v.baseMoved) : null
}

const DAY_MS = 86_400_000

/** `clean` / `conflict` / `unknown`: whether the tip merges into base, from
 *  the plan's own `git merge-tree --write-tree` run (`mergedTree` is null and
 *  `conflicts` true when it conflicts). */
export function mergeStatusOf(e) {
  if (e?.conflicts === true) return "conflict"
  if (e?.conflicts === false && typeof e.mergedTree === "string" && e.mergedTree) return "clean"
  return "unknown"
}

/** The next action for every distinct tip whose stored verdict is `salvage`,
 *  one item per tip sha (a local branch and its remote twin are one):
 *  `pr-candidate` (the verdict is fresh: open a PR with the reviewer's title)
 *  or `stale-salvage` (older than `staleDays`: nobody acted on it). Report
 *  only: nothing here opens a PR or deletes. Clean merges come first, then
 *  the newest verdicts. `entries` are branch_gc plan entries. */
export function buildSalvageFollowUp(entries, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now()
  const staleDays = typeof opts.staleDays === "number" && opts.staleDays >= 0 ? opts.staleDays : DEFAULT_SALVAGE_STALE_DAYS
  const bySha = new Map()
  for (const e of Array.isArray(entries) ? entries : []) {
    const v = e?.verdict
    if (!v || v.triage !== "salvage" || typeof e.sha !== "string") continue
    const remote = e.kind === "remote" || String(e.ref ?? "").startsWith("refs/remotes/")
    const openPr = openPrOf(e)
    const seen = bySha.get(e.sha)
    if (seen) {
      seen.refs.push(e.ref)
      if (remote && !seen.pushed) {
        seen.pushed = true
        seen.remote = e.remote ?? seen.remote
      }
      if (openPr !== null && seen.openPr === null) seen.openPr = openPr
      continue
    }
    const recorded = Date.parse(v.recordedAt ?? "")
    const verdictAgeDays = Number.isNaN(recorded) ? null : Math.max(0, Math.floor((nowMs - recorded) / DAY_MS))
    const firstLine = t => String(t ?? "").split("\n").map(l => l.trim()).find(l => l.length > 0)
    bySha.set(e.sha, {
      name: e.name,
      sha: e.sha,
      refs: [e.ref],
      // `gh pr create --head` needs the branch on the remote: a local-only
      // tip is pushed first (the report's command does it, the in-run draft
      // PR pass skips it).
      pushed: remote,
      remote: e.remote ?? "origin",
      // An open PR from this branch name: nothing to open.
      openPr,
      // No recording date (an older engine) cannot prove freshness: stale.
      action: verdictAgeDays !== null && verdictAgeDays <= staleDays ? "pr-candidate" : "stale-salvage",
      verdictAgeDays,
      merge: mergeStatusOf(e),
      baseMoved: typeof v.baseMoved === "number" ? v.baseMoved : null,
      title: firstLine(v.prTitle) ?? firstLine(v.salvage) ?? firstLine(e.subject) ?? e.name,
      titleFromReviewer: Boolean(firstLine(v.prTitle)),
    })
  }
  const rank = { clean: 0, unknown: 1, conflict: 2 }
  return [...bySha.values()].sort(
    (a, b) => rank[a.merge] - rank[b.merge] || (a.verdictAgeDays ?? Infinity) - (b.verdictAgeDays ?? Infinity) || a.name.localeCompare(b.name),
  )
}

/** The open PR number (or `true` when the number is unknown) of a branch_gc
 *  plan entry, from its hold reason or the forge's PR for its branch name;
 *  null when none is known. */
function openPrOf(e) {
  if (e?.headPr?.state === "open") return typeof e.headPr.number === "number" ? e.headPr.number : true
  return e?.holdReason === "open-pr" ? true : null
}

/** `main` for a base of `origin/main` (or `refs/remotes/origin/main`), the
 *  base itself when it names no remote: the `--base` of a PR. */
export function baseBranchOf(base) {
  const b = String(base || "origin/main").replace(/^refs\/(remotes|heads)\//, "")
  const slash = b.indexOf("/")
  return slash > 0 ? b.slice(slash + 1) : b
}

/** The body of the PR a salvage item proposes. */
export function salvagePrBody(item) {
  return (
    `Salvage of \`${item.name}\` (${String(item.sha).slice(0, 12)}): the repo-maintenance reviewer found work worth keeping that base lacks. ` +
    "Opened from the maintain report; check the diff before marking it ready."
  )
}

/** The shell command that opens the PR of pr-candidate `item` from the repo
 *  root (pushing a local-only branch first), or null when a PR is already
 *  open for it. `draft` adds `--draft`. */
export function salvagePrCommand(item, opts = {}) {
  if (item.openPr !== null && item.openPr !== undefined) return null
  const create =
    `gh pr create${opts.draft ? " --draft" : ""} --base ${shellArg(baseBranchOf(opts.base))} --head ${shellArg(item.name)} ` +
    `--title ${shellArg(item.title)} --body ${shellArg(salvagePrBody(item))}`
  return item.pushed ? create : `git push -u ${shellArg(item.remote ?? "origin")} ${shellArg(item.name)} && ${create}`
}

/** The PRs the opt-in draft PR pass opens: every pr-candidate already on
 *  the remote with no open PR. Empty unless {@link openDraftPrsEnabled}. A
 *  local-only branch is never pushed by the run: its row keeps the command. */
export function draftPrTargets(b) {
  // The leftover pass opens these same PRs (and more), under its own cap.
  if (leftoversEnabled(b) || !openDraftPrsEnabled(b)) return []
  const base = baseBranchOf(b.steps?.branchGcVerify?.plan?.base)
  return (Array.isArray(b.steps?.salvageFollowUp) ? b.steps.salvageFollowUp : [])
    .filter(i => i.action === "pr-candidate" && i.pushed && (i.openPr === null || i.openPr === undefined))
    .map(i => ({ sha: i.sha, name: i.name, head: i.name, base, title: i.title, body: salvagePrBody(i) }))
}

/** The config key that turns the draft PR pass on. */
export const OPEN_DRAFT_PRS_CONFIG_KEY = "maintain.salvage.openDraftPrs"

/** Is the draft PR pass on? The `openDraftPrs` input when given, else the
 *  daemon config `maintain.salvage.openDraftPrs` read by the `draftPrConfig`
 *  step (a tolerant map over `config_get`: an unreadable config is off). */
export function openDraftPrsEnabled(b) {
  if (typeof b.input?.openDraftPrs === "boolean") return b.input.openDraftPrs
  const results = Array.isArray(b.steps?.draftPrConfig?.results) ? b.steps.draftPrConfig.results : []
  const got = results.find(r => r?.status === "fulfilled")?.value
  const row = Array.isArray(got?.keys) ? got.keys.find(k => k?.path === OPEN_DRAFT_PRS_CONFIG_KEY) : undefined
  return row?.effective === true
}

/** Draft PRs the leftover pass may open per run. */
export const DEFAULT_MAX_DRAFT_PRS = 5

/** Is the leftover pass on? It commits, pushes and removes worktrees, so it
 *  needs `applyMerged` as well as its own opt-in. */
export function leftoversEnabled(b) {
  return b.input?.applyMerged === true && b.input?.resolveLeftovers === true
}

/** May the leftover pass act in this worktree_gc plan entry's worktree? The
 *  plan's own holds (live session, recent activity) say no; worktree_gc
 *  re-checks everything anyway. */
function idleWorktreeEntry(w) {
  return Boolean(w?.path && w.head) && !w.orphan && !w.prunable && !w.holdReason && w.class !== "reclaim" && w.liveness?.state === "idle"
}

/** What `worktree_gc` is asked to settle (`leftovers`), empty when the pass
 *  is off:
 *  - `publish`: every salvage tip, fresh or stale, clean merges first. A tip
 *    checked out in a worktree that is dirty or in use is left alone; one with
 *    an open PR is only there to have its idle worktree removed.
 *  - `park`: idle worktrees with uncommitted changes or a detached HEAD, which
 *    no reviewer can judge until the work sits on a branch. */
export function leftoverRequests(b) {
  if (!leftoversEnabled(b)) return []
  const worktrees = Array.isArray(b.steps?.worktreeGcPlan?.plan) ? b.steps.worktreeGcPlan.plan : []
  const out = []
  for (const i of Array.isArray(b.steps?.salvageFollowUp) ? b.steps.salvageFollowUp : []) {
    if (!i.refs?.some(r => /^refs\/(heads|remotes\/origin)\//.test(String(r)))) continue
    const w = worktrees.find(x => x?.branch === i.name)
    if (w && (!idleWorktreeEntry(w) || w.head !== i.sha || treeState(w.tree) !== "clean")) continue
    if (!w && i.openPr !== null && i.openPr !== undefined) continue
    out.push({
      action: "publish",
      branch: i.name,
      sha: i.sha,
      ...(w ? { path: w.path } : {}),
      title: i.title,
      body: salvagePrBody(i),
    })
  }
  const publishing = new Set(out.map(r => r.path).filter(Boolean))
  for (const w of worktrees) {
    if (!idleWorktreeEntry(w) || publishing.has(w.path)) continue
    if (treeState(w.tree) !== "dirty" && w.branch) continue
    out.push({ action: "park", path: w.path, sha: w.head })
  }
  return out
}

/** The leftover pass's outcomes (empty when it was off, failed or idle). */
function leftoverOutcomes(b) {
  const got = b.steps?.leftoverResolve?.leftovers
  return Array.isArray(got) ? got : []
}

/** The one list only a person can settle: leftovers the pass refused for
 *  good, worktrees it could not remove, and stored verdicts that decide
 *  nothing (`unclear`, `in-progress`, or a deletion the gate did not back).
 *  `[{ name, why }]`, one per branch or worktree. */
export function leftoverQuestions(b) {
  const out = new Map()
  for (const o of leftoverOutcomes(b)) {
    const name = o.branch ?? o.path
    if (o.result === "needs-human") out.set(name, { name, why: o.reason ?? "refused" })
    else if (o.result === "published" && o.path && o.worktreeRemoved !== true)
      out.set(name, { name, why: `PR open, worktree kept (${o.reason ?? "not removed"}): ${o.path}` })
  }
  const records = verdictRecordsBySha(b.steps?.verdictRecords)
  for (const e of b.steps?.branchGcVerify?.plan?.entries ?? []) {
    const v = e?.verdict
    if (!v || v.triage === "salvage" || v.agree === true || openPrOf(e) !== null || out.has(e.name)) continue
    if (e.class !== "review" && !(e.class === "hold" && e.holdReason === "worktree")) continue
    const why = verdictReason(records.get(e.sha))
    out.set(e.name, { name: e.name, why: `reviewer says ${v.triage}${why ? `: ${why}` : ""}` })
  }
  return [...out.values()]
}

/** Names listed per kind of question; the run output has them all, with details. */
const QUESTION_LIST_CAP = 10

/** The report's "Leftovers" section: what was settled, what waits, and the
 *  questions. Empty when the pass is off. */
export function leftoverLines(b) {
  if (!leftoversEnabled(b)) return []
  const lines = ["", "## Leftovers"]
  const step = b.steps?.leftoverResolve
  if (step?.failed) return [...lines, `- not run: ${step.error}`]
  const outcomes = leftoverOutcomes(b)
  const published = outcomes.filter(o => o.result === "published")
  const opened = published.filter(o => o.prOpened)
  const parked = outcomes.filter(o => o.result === "parked")
  const removed = published.filter(o => o.worktreeRemoved === true)
  const skipped = outcomes.filter(o => o.result === "skipped")
  const waiting = skipped.filter(o => String(o.reason ?? "").startsWith("waiting:"))
  const worktreeOutcomes = Array.isArray(b.steps?.worktreeGcApply?.outcomes) ? b.steps.worktreeGcApply.outcomes : []
  const gone = countOutcomes(worktreeOutcomes, "reclaimed") + countOutcomes(worktreeOutcomes, "removed-keep-branch")
  const questions = leftoverQuestions(b)
  const approvals = operatorApprovalQueue(b).length
  lines.push(
    `- settled: ${gone + removed.length} worktree(s) removed, ${opened.length} draft PR(s) opened, ${parked.length} worktree(s) committed locally for the next review`,
    `- waiting: ${waiting.length} for a later run (${b.input?.maxDraftPrs ?? DEFAULT_MAX_DRAFT_PRS} new PRs at most per run), ${skipped.length - waiting.length} in use or changed since the plan`,
    `- needs your answer: ${questions.length + approvals}`,
  )
  for (const o of opened) lines.push(`  - draft PR for \`${o.branch}\`: ${o.prUrl}`)
  for (const o of parked.slice(0, REPORT_LIST_CAP)) lines.push(`  - committed on \`${o.branch}\` (${String(o.sha ?? "").slice(0, 9)}): ${o.path}`)
  if (parked.length > REPORT_LIST_CAP) lines.push(moreLine("  ", parked.length, "the run output's `leftovers`"))
  if (questions.length + approvals > 0) {
    lines.push("", "### Needs your answer", "No work below was deleted. Unless a line says a PR is open, nothing was changed either.")
    // One line per kind of question (the text before the first ":"), so twenty
    // worktrees held for the same reason are one thing to decide.
    const kinds = new Map()
    for (const q of questions) {
      const kind = q.why.split(":")[0]
      kinds.set(kind, [...(kinds.get(kind) ?? []), q])
    }
    const short = s => (s.length > 200 ? `${s.slice(0, 199)}…` : s)
    for (const [kind, qs] of kinds) {
      if (qs.length === 1) lines.push(`- \`${qs[0].name}\`: ${short(qs[0].why)}`)
      else lines.push(`- ${short(kind)} (${qs.length}): ${formatNameList(qs.map(q => String(q.name).split("/").slice(-2).join("/")), QUESTION_LIST_CAP, "the run output's `leftoverQuestions`")}`)
    }
    if (approvals > 0) lines.push(`- ${approvals} tip(s) the reviewer would delete, under the line guard: run the approval script of the "Human decision queue"`)
  }
  return lines
}

/** What the draft PR pass did per tip sha: `{ url }` or `{ error }`, from the
 *  `draftPrs` map (results in `draftPrTargets` order). */
export function draftPrOutcomes(b) {
  const targets = Array.isArray(b.steps?.draftPrTargets) ? b.steps.draftPrTargets : []
  const results = Array.isArray(b.steps?.draftPrs?.results) ? b.steps.draftPrs.results : []
  const out = new Map()
  targets.forEach((t, i) => {
    const r = results[i]
    if (!r) return
    if (r.status === "fulfilled") {
      const url = r.value?.report?.url
      out.set(t.sha, typeof url === "string" && url ? { url } : { error: "gh printed no PR url" })
    } else {
      const msg = String(r.error ?? "unknown").split("\n").map(l => l.trim()).find(l => l.length > 0) ?? "unknown"
      out.set(t.sha, { error: msg.length > 200 ? `${msg.slice(0, 199)}…` : msg })
    }
  })
  return out
}

/** Report lines for {@link buildSalvageFollowUp}'s items (none when empty).
 *  `opts`: `staleDays`, `repoRoot`, `base`, `draftPrs` (whether the draft PR
 *  pass was on) and `draftOutcomes` ({@link draftPrOutcomes}). */
export function salvageFollowUpLines(items, opts = {}) {
  if (items.length === 0) return []
  const staleDays = opts.staleDays ?? DEFAULT_SALVAGE_STALE_DAYS
  const outcomes = opts.draftOutcomes ?? new Map()
  const candidates = items.filter(i => i.action === "pr-candidate")
  const stale = items.filter(i => i.action === "stale-salvage")
  const lines = ["", `## Salvage follow-up (${items.length})`]
  lines.push(
    "Nothing here deletes a branch. A `salvage` verdict ends in one of two next actions: " +
      `\`pr-candidate\` (verdict at most ${staleDays}d old: open a PR with the proposed title) or \`stale-salvage\` (older: re-review or abandon). ` +
      "Merge status is `git merge-tree --write-tree` of the tip against base. " +
      (opts.draftPrs
        ? "`maintain.salvage.openDraftPrs` is on: this run opened each pushed candidate with no open PR as a draft PR (outcome on its row)."
        : "No PR is opened by the run unless `maintain.salvage.openDraftPrs` (or the `openDraftPrs` input) is true; then each pushed candidate with no open PR is opened as a draft."),
  )
  const facts = i =>
    `${i.merge}${i.baseMoved !== null ? ` - base +${i.baseMoved} commits since the verdict` : ""}` +
    `${i.verdictAgeDays !== null ? ` - verdict ${i.verdictAgeDays}d old` : " - verdict undated"} - ` +
    `${i.titleFromReviewer ? "proposed title" : "title (no reviewer proposal)"}: ${i.title}`
  const draftNote = i => {
    const o = outcomes.get(i.sha)
    if (o?.url) return ` - draft PR opened: ${o.url}`
    if (o?.error) return ` - draft PR failed: ${o.error}`
    return ""
  }
  if (candidates.length > 0) {
    lines.push(`- **pr-candidate (${candidates.length})**:`)
    for (const i of candidates.slice(0, REPORT_LIST_CAP)) lines.push(`  - \`${i.name}\` - ${facts(i)}${draftNote(i)}`)
    if (candidates.length > REPORT_LIST_CAP) lines.push(moreLine("  ", candidates.length, "the run output's `salvage`"))
    // Ready to paste: one command per candidate not already handled.
    const cmds = []
    for (const i of candidates.slice(0, REPORT_LIST_CAP)) {
      if (outcomes.get(i.sha)?.url) continue
      const cmd = salvagePrCommand(i, { base: opts.base })
      const pr = i.openPr === true ? "a PR" : `PR #${i.openPr}`
      if (!cmd) cmds.push(`# ${i.name}: ${pr} is already open, nothing to do`)
      else {
        const notes = [i.merge === "conflict" ? `conflicts with ${baseBranchOf(opts.base)}, rebase it` : null, i.pushed ? null : "not on the remote yet, pushed first"].filter(Boolean)
        cmds.push(`# ${i.name}${notes.length > 0 ? `: ${notes.join("; ")}` : ""}`, cmd)
      }
    }
    if (cmds.length > 0) {
      lines.push("", "To open them, from your own shell (add `--draft` for a draft):", "", "```sh")
      if (opts.repoRoot) lines.push(`cd ${shellArg(opts.repoRoot)}`)
      lines.push(...cmds, "```")
    }
  }
  if (stale.length > 0) {
    lines.push(`- **stale-salvage (${stale.length})**:`)
    for (const i of stale.slice(0, REPORT_LIST_CAP)) {
      const age = i.verdictAgeDays !== null ? `verdict ${i.verdictAgeDays}d old` : "verdict undated"
      lines.push(`  - \`${i.name}\` - re-review or abandon (${age}) - ${facts(i).replace(/ - verdict (\d+d old|undated)/, "")}`)
    }
    if (stale.length > REPORT_LIST_CAP) lines.push(moreLine("  ", stale.length, "the run output's `salvage`"))
  }
  return lines
}

/** One `review`-class branch_gc plan entry per BRANCH NAME — a local branch
 *  and its remote twin share one review instead of costing the reviewer two
 *  turns, whether they share a tip (grouped by sha, as before) or DIVERGED
 *  (`foo` @ newer sha, `origin/foo` @ older sha: one reviewer inspects both
 *  tips — the older one may carry work the newer does not). Mirrors
 *  `branchReviewQueue()` (`packages/worktree/src/branch-gc.ts`), reimplemented
 *  here because that function isn't exposed through the `branch_gc` MCP tool
 *  (only the CLI's `review-queue` subcommand calls it directly) — including
 *  its skip of a tip that already carries a stored verdict (verdicts are
 *  keyed by sha, so only tips that moved get re-reviewed).
 *
 *  The merged item keeps the NEWEST unreviewed tip as its primary `sha`
 *  (with that tip's coverage fields) and carries the older unreviewed tips
 *  as `otherTips` (`[{ sha, refs }]`, newest first); `allTips` lists every
 *  unreviewed tip and `refs` is the union across them. A name is
 *  "already reviewed" — and left out of the queue — only when EVERY review
 *  tip under that name carries a verdict; a partially reviewed name stays
 *  queued with only its unreviewed tips. Returns the queue (oldest first,
 *  then the larger residual) plus how many names were skipped as already
 *  reviewed.
 *
 *  `opts.rereviewUncited` (default true) also queues, once, every tip whose
 *  stored verdict {@link needsUncitedRereview}: such an item carries
 *  `rereview` (the reviewer's instructions) and only those tips. Unreviewed
 *  tips keep priority: the queue is every unreviewed item first, then the
 *  re-reviews (each part newest first), so `maxReviews` reaches a re-review
 *  only once every unreviewed tip is picked. A name that still has an
 *  unreviewed tip is reviewed for that tip alone; its re-review tips wait for
 *  a later run. `rereviewQueued` counts the re-review items. */
export function buildReviewQueue(branchGcPlanResult, worktreeGcPlanResult, opts = {}) {
  const plan = branchGcPlanResult?.plan
  const entries = Array.isArray(plan?.entries) ? plan.entries : []
  const heldWorktrees = opts.reviewHeldWorktrees === false ? new Map() : reviewableWorktrees(worktreeGcPlanResult)
  const reviewable = e => e.class === "review" || heldWorktreeOf(e, heldWorktrees) !== null
  // Per tip sha: a local ref and its remote twin share one verdict.
  // sha → the reviewer's instructions. A salvage verdict whose base moved a lot
  // comes first in the lookup, so the two reasons never collide on one tip.
  const rereviewWhy = new Map()
  const rereviewKind = new Map()
  for (const e of entries) {
    if (!reviewable(e) || rereviewWhy.has(e.sha)) continue
    if (opts.rereviewSalvage !== false) {
      const why = salvageRereviewReason(e, opts.salvageRereviewMoved)
      if (why) {
        rereviewWhy.set(e.sha, why)
        rereviewKind.set(e.sha, "salvage")
        continue
      }
    }
    if (opts.rereviewUncited !== false && needsUncitedRereview(e, plan)) {
      rereviewWhy.set(e.sha, REREVIEW_UNCITED_WHY)
      rereviewKind.set(e.sha, "uncited")
    }
  }
  const rereviewShas = new Set(rereviewWhy.keys())
  const bySha = new Map()
  const dates = new Map()
  for (const e of entries) {
    if (!reviewable(e)) continue
    dates.set(e.sha, e.date ?? "")
    const rereview = rereviewShas.has(e.sha)
    if (e.verdict && !rereview) continue
    const seen = bySha.get(e.sha)
    if (seen) {
      seen.refs.push(e.ref)
      // Refs sharing a tip: keep the line coverage from whichever carries it.
      if (!seen.lineCoverage && e.lineCoverage) seen.lineCoverage = e.lineCoverage
      continue
    }
    const heldPath = heldWorktreeOf(e, heldWorktrees)
    const pr = prEvidenceOf(e, heldPath, worktreeGcPlanResult)
    const cherry = typeof e.cherry?.total === "number" && typeof e.cherry?.unmatched === "number" ? e.cherry : null
    bySha.set(e.sha, {
      name: e.name,
      kind: e.kind,
      sha: e.sha,
      ageDays: e.ageDays,
      author: e.author,
      subject: e.subject,
      history: e.history,
      pr,
      prState: pr.state,
      prNumber: pr.number,
      prSummary: formatPrState(pr),
      cherry,
      cherrySummary: formatCherry(cherry),
      base: plan?.baseSha ?? null,
      // branch_gc sets `compareBase` on EVERY unmerged entry (base itself for
      // a current-history tip, the anchor for a pre-rewrite one) — only the
      // pre-rewrite anchor is news to the reviewer, and the prompt's
      // "pre-rewrite history" note keys off this field.
      compareBase: e.history === "pre-rewrite" ? (e.compareBase ?? null) : null,
      mergeBase: e.mergeBase ?? null,
      mergedTree: e.mergedTree ?? null,
      conflicts: e.conflicts ?? null,
      ahead: e.ahead,
      behind: e.behind,
      pushed: e.pushed ?? null,
      coverage: e.coverage ?? null,
      residualFiles: e.residualFiles ?? [],
      residualFileCount: e.residualFileCount ?? 0,
      lineCoverage: e.lineCoverage ?? null,
      refs: [e.ref],
      ...(heldPath ? { worktree: heldPath } : {}),
      ...(rereview ? { rereview: rereviewWhy.get(e.sha), rereviewKind: rereviewKind.get(e.sha) } : {}),
    })
  }
  // Merge candidates whose refs share one branch NAME: `foo` and `origin/foo`
  // with different tips were two queue items and two reviewers (4 of 40
  // reviewer turns wasted in dogfood run 4).
  const byName = new Map()
  for (const c of bySha.values()) {
    const sibs = byName.get(c.name)
    if (sibs) sibs.push(c)
    else byName.set(c.name, [c])
  }
  const queue = []
  const rereviews = []
  for (const all of byName.values()) {
    // A name with an unreviewed tip is reviewed for those tips only.
    const fresh = all.filter(c => !c.rereview)
    const sibs = fresh.length > 0 ? fresh : all
    sibs.sort((a, b) => String(dates.get(b.sha) ?? "").localeCompare(String(dates.get(a.sha) ?? "")))
    const [primary, ...rest] = sibs
    // Every item carries `allTips` (the verdict-check map iterates it); a
    // single-tip item's `allTips` is just itself, and `otherTips` appears
    // only when there IS an older tip (the prompt's extra section keys off it).
    primary.allTips = sibs.map(c => ({ sha: c.sha, refs: c.refs }))
    if (rest.length > 0) {
      primary.otherTips = rest.map(c => ({ sha: c.sha, refs: c.refs }))
      primary.refs = sibs.flatMap(c => c.refs)
    }
    ;(primary.rereview ? rereviews : queue).push(primary)
  }
  const newestFirst = (a, b) =>
    (a.ageDays ?? Number.POSITIVE_INFINITY) - (b.ageDays ?? Number.POSITIVE_INFINITY) ||
    (b.residualFileCount ?? 0) - (a.residualFileCount ?? 0)
  queue.sort(newestFirst)
  rereviews.sort(newestFirst)
  queue.push(...rereviews)
  // A name is "already reviewed" only when EVERY review tip under it carries
  // a verdict — a name with one reviewed and one unreviewed tip is still
  // queued (with only the unreviewed tips).
  const pendingNames = new Set(queue.map(c => c.name))
  const fullyReviewed = new Set()
  for (const e of entries) {
    if (reviewable(e) && e.verdict && !pendingNames.has(e.name)) fullyReviewed.add(e.name)
  }
  return { queue, alreadyReviewed: fullyReviewed.size, rereviewQueued: rereviews.length }
}

/** `maxReviews` as a non-negative integer, else the default. */
function reviewCap(input) {
  const n = input?.maxReviews
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_MAX_REVIEWS
}

/** `names` as inline code, at most `cap` of them, then `… and N more`
 *  (`(full list: <where>)` when the caller names where the rest is). */
export function formatNameList(names, cap = REPORT_LIST_CAP, where) {
  const shown = names.slice(0, cap).map(n => `\`${n}\``).join(", ")
  return names.length > cap ? `${shown}, … and ${names.length - cap} more${fullListAt(where)}` : shown
}

/** ` (full list: <where>)`, or nothing when `where` is unset. */
function fullListAt(where) {
  return where ? ` (full list: ${where})` : ""
}

/** The `… and N more` line under a capped list, naming where the rest is. */
function moreLine(prefix, total, where) {
  return `${prefix}- … and ${total - REPORT_LIST_CAP} more${fullListAt(where)}`
}

/** Distinct branch names (keyed by name across ref kinds) per class and
 *  status, from `summary.distinct`. Recomputed from the plan entries for a
 *  branch_gc that predates it. */
export function distinctBranchCounts(branchGcPlanResult) {
  const d = branchGcPlanResult?.summary?.distinct
  if (d && typeof d.branches === "number") return d
  const entries = Array.isArray(branchGcPlanResult?.plan?.entries) ? branchGcPlanResult.plan.entries : []
  if (entries.length === 0) return null
  const names = new Set()
  const byClass = { reclaim: new Set(), review: new Set(), hold: new Set() }
  const byStatus = new Map()
  for (const e of entries) {
    names.add(e.name)
    byClass[e.class]?.add(e.name)
    const key = e.holdReason === "protected" || e.holdReason === "worktree" || e.holdReason === "open-pr" ? "protected" : e.status
    if (!byStatus.has(key)) byStatus.set(key, new Set())
    byStatus.get(key).add(e.name)
  }
  return {
    branches: names.size,
    refs: entries.length,
    byClass: { reclaim: byClass.reclaim.size, review: byClass.review.size, hold: byClass.hold.size },
    byStatus: Object.fromEntries([...byStatus].map(([k, v]) => [k, v.size])),
  }
}

/** Per-kind ref count of `status` from `summary.byStatus`. */
function refsWithStatus(summary, status) {
  return Object.values(summary?.byStatus ?? {}).reduce((n, byKind) => n + (byKind?.[status] ?? 0), 0)
}

/** `s` single-quoted for a POSIX shell when it is not a plain word. */
function shellArg(s) {
  const str = String(s)
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(str) ? str : `'${str.replace(/'/g, `'\\''`)}'`
}

/** The full ref of a branch_gc outcome or plan entry: its own `ref`, else
 *  rebuilt from its kind and name (an older engine). Null when unknown. */
function refOf(o) {
  if (typeof o?.ref === "string" && o.ref) return o.ref
  if (o?.kind === "local" && o.name) return `refs/heads/${o.name}`
  if (o?.kind === "remote" && o.name) return `refs/remotes/${o.remote ?? "origin"}/${o.name}`
  return null
}

/** `YYYY-MM-DD` (UTC) of `nowMs`. */
function dayStamp(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10)
}

/** The tips an operator approval would let `branch_gc` reclaim: the stored
 *  verdict agreed but the line-coverage guard (`verdictGuard`, under the
 *  plan's `minLineCoverage`) refuses it. With `applyMerged` + `applyReviewed`
 *  these are the apply's `refused-guard` outcomes (the verified-pr, dep-bump
 *  and history-covered passes already failed on them); otherwise the verify
 *  plan's `review` entries whose agreeing, operator-free verdict sits under
 *  the guard (an apply might still pass some of them by those passes).
 *  `[{ sha, names, kinds, refs, outcome: { guard, ... }, pct }]`, one per tip,
 *  lowest coverage first, unknown coverage last. */
export function operatorApprovalQueue(b) {
  const plan = b.steps?.branchGcVerify?.plan ?? b.steps?.branchGcPlan?.plan
  const entries = Array.isArray(plan?.entries) ? plan.entries : []
  const min = typeof plan?.minLineCoverage === "number" ? plan.minLineCoverage : DEFAULT_MIN_LINE_COVERAGE
  const applied = b.input?.applyMerged === true && b.input?.applyReviewed === true
  const rows = applied
    ? (Array.isArray(b.steps?.branchGcApply?.outcomes) ? b.steps.branchGcApply.outcomes : []).filter(o => o?.result === "refused-guard")
    : entries
        .filter(e => e?.class === "review" && e.verdict?.agree === true && !e.verdict.operator && typeof e.lineCoverage?.pct === "number" && e.lineCoverage.pct < min)
        .map(e => ({ ...e, guard: `line coverage ${e.lineCoverage.pct}% of ${e.lineCoverage.added ?? "?"} added lines (< ${min}%)` }))
  return groupOutcomesBySha(rows)
    .map(g => {
      const refs = []
      for (const o of [...rows, ...entries]) {
        if (o?.sha !== g.sha) continue
        const r = refOf(o)
        if (r && !refs.includes(r)) refs.push(r)
      }
      return { ...g, refs, pct: lineCoveragePctOfGuard(g.outcome.guard) }
    })
    .sort((a, b) => (a.pct ?? Number.POSITIVE_INFINITY) - (b.pct ?? Number.POSITIVE_INFINITY))
}

/** The operator approval script for `tips` ({@link operatorApprovalQueue}):
 *  first one verified `git bundle` of every queued ref minus base (so the
 *  work survives whatever deletes it later), then one
 *  `agentproto branch gc approve <full sha>` per tip with its coverage in a
 *  comment. Only an operator can run it: an agent session gets HTTP 403 from
 *  the approve route, on purpose. `opts`: `repoRoot`, `repoName`, `base`,
 *  `minLineCoverage`, `nowMs`. */
export function operatorApprovalScript(tips, opts = {}) {
  const repoName = safeRepoDirName(opts.repoName)
  const base = opts.base || "origin/main"
  const min = typeof opts.minLineCoverage === "number" ? opts.minLineCoverage : DEFAULT_MIN_LINE_COVERAGE
  const date = dayStamp(opts.nowMs ?? Date.now())
  const refs = [...new Set(tips.flatMap(t => t.refs ?? []))]
  return [
    "#!/bin/sh",
    `# Operator approvals for ${repoName}, written by the maintain run of ${date}.`,
    `# ${tips.length} tip(s): the reviewer's verdict agreed to delete each one, branch_gc's line-coverage guard (< ${min}%) refused it.`,
    "# Run it yourself, from your own shell: an agent session is refused (HTTP 403), on purpose.",
    "# Delete the approve line of any tip you do not approve. This script deletes nothing: the next maintain",
    "# run with applyMerged and applyReviewed deletes the approved tips and writes a restore log.",
    "set -eu",
    'BY="${BY:?usage: BY=<your name> sh $0}"',
    `REPO=${shellArg(opts.repoRoot ?? ".")}`,
    `OUT="\${AGENTPROTO_HOME:-$HOME/.agentproto}/branch-gc/"${shellArg(repoName)}`,
    `BUNDLE="$OUT/approve-${date}.bundle"`,
    'mkdir -p "$OUT"',
    `# 1. Keep every tip before anything can delete it: one verified bundle of what ${base} lacks.`,
    'git -C "$REPO" bundle create "$BUNDLE" \\',
    ...refs.map(r => `  ${shellArg(r)} \\`),
    `  ${shellArg(`^${base}`)}`,
    'git -C "$REPO" bundle verify "$BUNDLE" >/dev/null',
    'echo "bundle: $BUNDLE (restore a branch: git fetch $BUNDLE <ref>:<ref>)"',
    "# 2. One operator approval per tip (full sha). A refused tip does not stop the others.",
    "failed=0",
    ...tips.map(
      t =>
        `agentproto branch gc approve ${t.sha} --by "$BY" --repo "$REPO" || failed=$((failed + 1))` +
        `  # ${t.pct !== null && t.pct !== undefined ? `${t.pct}%` : "unknown"} line coverage: ${t.names.join(", ")}`,
    ),
    'if [ "$failed" -gt 0 ]; then echo "$failed approval(s) refused, see above" >&2; exit 1; fi',
    "",
  ].join("\n")
}

/** A repo name usable as one path segment. */
function safeRepoDirName(name) {
  const s = String(name || "repo").replace(/[^A-Za-z0-9._-]/g, "_")
  return s === "." || s === ".." ? "_" : s
}

/** Where the approval script is written:
 *  `$AGENTPROTO_HOME/branch-gc/<repo>/approve-<YYYY-MM-DD>.sh` (the home
 *  defaults to `~/.agentproto`, like branch_gc's own restore logs). */
export function approvalScriptPath(repoName, nowMs, home) {
  const root = home || process.env.AGENTPROTO_HOME || join(homedir(), ".agentproto")
  return join(root, "branch-gc", safeRepoDirName(repoName), `approve-${dayStamp(nowMs)}.sh`)
}

/** The `approvalScript` step: build the operator approval script of this run
 *  and write it (mode 0755) under {@link approvalScriptPath}. Never throws: a
 *  failed write is returned (`written: false`, `error`) and the report still
 *  carries the script. `{ tips, path, written, content?, error? }`. */
export function writeOperatorApprovalScript(b, opts = {}) {
  const tips = operatorApprovalQueue(b)
  if (tips.length === 0) return { tips: 0, path: null, written: false }
  const plan = b.steps?.branchGcVerify?.plan ?? b.steps?.branchGcPlan?.plan
  const nowMs = typeof b.input?.nowMs === "number" ? b.input.nowMs : Date.now()
  const content = operatorApprovalScript(tips, {
    repoRoot: plan?.repoRoot,
    repoName: plan?.repoName,
    base: plan?.base,
    minLineCoverage: plan?.minLineCoverage,
    nowMs,
  })
  const path = approvalScriptPath(plan?.repoName, nowMs, opts.home)
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, { mode: 0o755 })
    chmodSync(path, 0o755)
    return { tips: tips.length, path, written: true, content }
  } catch (err) {
    return { tips: tips.length, path, written: false, content, error: err instanceof Error ? err.message : String(err) }
  }
}

/** The report's operator-approval instructions for the decision queue: how
 *  to run the approval script, where it was saved, and the script itself.
 *  `saved` is the `approvalScript` step's result, when the run wrote one. */
export function operatorApprovalHowTo(script, saved) {
  const where = saved?.written
    ? [`Saved as \`${saved.path}\`: run \`BY=<your name> sh ${shellArg(saved.path)}\`.`, ""]
    : saved?.path
      ? [`Not saved to \`${saved.path}\` (${saved.error ?? "write failed"}): copy it from here.`, ""]
      : []
  return [
    "To approve them, run this script from your own shell (an agent session is refused with HTTP 403, on purpose). " +
      "It first writes a verified `git bundle` of every queued ref (what base lacks), then records one operator " +
      "approval per tip: `agentproto branch gc approve` copies each stored verdict, refuses a tip whose verdict did " +
      "not agree or whose branch moved since (the others still go through), and `--by` must differ from the reviewer. " +
      "Delete the approve line of any tip you do not approve; add `--dry-run` to an approve line to see what it records, `--note <why>` to say why.",
    "",
    ...where,
    "```sh",
    ...script.replace(/\n$/, "").split("\n"),
    "```",
    "",
    "The next run with `applyMerged: true` and `applyReviewed: true` then deletes them and writes a restore log.",
  ]
}

/** One human decision queue row for tip group `g` (`{ sha, names, kinds,
 *  outcome }`): its names and sha, line coverage and the guard's refusal,
 *  then what the human needs to decide without cross-referencing: the
 *  stored verdict, the PR evidence and the reviewer's one-line reason. */
export function decisionQueueLine(g, pct, evidence, record) {
  const triage = record?.triage?.verdict ?? evidence?.triage ?? "unknown"
  return (
    `- ${tipLabel(g)} - ${pct !== null ? `${pct}%` : "unknown"} line coverage (${g.outcome.guard})` +
    ` - verdict: ${triage} - PR: ${formatPrState(evidence?.pr).replace(/ PR #(\d+)/, " #$1")}` +
    ` - reason: ${verdictReason(record)}`
  )
}

/** The decision-queue evidence of tip `sha` from the verify plan: its stored
 *  verdict's triage and its PR evidence ({@link prEvidenceOf}, through the
 *  worktree_gc entry when the branch was held by a reviewable worktree). */
function tipEvidenceOf(sha, branchGcVerifyResult, worktreeGcPlanResult) {
  const entries = (branchGcVerifyResult?.plan?.entries ?? []).filter(e => e?.sha === sha)
  if (entries.length === 0) return { triage: null, pr: { state: "unknown", number: null } }
  const held = reviewableWorktrees(worktreeGcPlanResult)
  // A local ref and its remote twin share the tip: take the best PR answer.
  const prs = entries.map(e => prEvidenceOf(e, heldWorktreeOf(e, held), worktreeGcPlanResult))
  const pr = prs.find(p => p.state !== "unknown") ?? prs[0]
  return { triage: entries.find(e => e.verdict)?.verdict?.triage ?? null, pr }
}

/** `branch_gc` apply outcomes grouped by tip sha, first-seen order: a local
 *  branch and its origin twin are ONE tip with two refs, so the report counts
 *  and lists it once (the same unit as `summary.distinct`).
 *  `[{ sha, names, kinds, outcome }]`, `outcome` being the first ref's. */
export function groupOutcomesBySha(outcomes) {
  const bySha = new Map()
  for (const o of outcomes) {
    const key = o.sha ?? `${o.kind}:${o.name}`
    let g = bySha.get(key)
    if (!g) {
      g = { sha: o.sha, names: [], kinds: [], outcome: o }
      bySha.set(key, g)
    }
    if (!g.names.includes(o.name)) g.names.push(o.name)
    if (o.kind && !g.kinds.includes(o.kind)) g.kinds.push(o.kind)
  }
  return [...bySha.values()]
}

/** A tip's names and ref kinds: `` `name` [local, remote] ``. */
function tipNames(g) {
  return `${g.names.map(n => `\`${n}\``).join(", ")}${g.kinds.length > 0 ? ` [${g.kinds.join(", ")}]` : ""}`
}

/** One tip on one line: `` `name` (sha) [local, remote] ``. */
function tipLabel(g) {
  return `${g.names.map(n => `\`${n}\``).join(", ")} (${g.sha})${g.kinds.length > 0 ? ` [${g.kinds.join(", ")}]` : ""}`
}

/** {@link formatNameList} for tip groups: one item per tip, kinds inline. */
function formatTipList(groups, cap = REPORT_LIST_CAP, where) {
  const shown = groups.slice(0, cap).map(tipNames).join(", ")
  return groups.length > cap ? `${shown}, … and ${groups.length - cap} more${fullListAt(where)}` : shown
}

/** Why each file of a `verified-pr` proof did not block the pass, as one
 *  short clause: `2 touched by #1101, 1 changeset, 1 moved/deleted on base,
 *  1 manifest-proven`. */
export function verifiedPrWhy(proof) {
  const files = Array.isArray(proof?.files) ? proof.files : []
  const parts = []
  const byPr = new Map()
  for (const f of files) if (f.why === "pr-touched") byPr.set(f.pr, (byPr.get(f.pr) ?? 0) + 1)
  for (const [pr, n] of byPr) parts.push(`${n} touched by #${pr}`)
  const changesets = files.filter(f => f.why === "changeset").length
  if (changesets > 0) parts.push(`${changesets} changeset`)
  const gone = files.filter(f => f.why === "gone-on-base").length
  if (gone > 0) parts.push(`${gone} moved/deleted on base`)
  const manifest = files.filter(f => f.why === "manifest-proven").length
  if (manifest > 0) parts.push(`${manifest} manifest-proven`)
  return parts.length > 0 ? `uncovered files: ${parts.join(", ")}` : "no uncovered file"
}

/** What a `dep-bump` proof checked, as one short clause:
 *  `3 dependency, 1 version, 12 lockfile, 5 changeset line(s) in package.json, packages/a/package.json`. */
export function depBumpWhy(proof) {
  const files = Array.isArray(proof?.packageFiles) ? proof.packageFiles : []
  return (
    `${proof?.dependencies ?? 0} dependency, ${proof?.versions ?? 0} version, ${proof?.lockfileLines ?? 0} lockfile, ` +
    `${proof?.changesetLines ?? 0} changeset line(s)${files.length > 0 ? ` in ${files.join(", ")}` : ""}`
  )
}

/** What a `history-covered` proof found, as one short clause:
 *  `3 line(s) found in base history: catalog/snapshot.json (3, a1b2c3d4e5..f6a7b8c9d0)`. */
export function historyCoveredWhy(proof) {
  const files = Array.isArray(proof?.files) ? proof.files : []
  const shown = files.slice(0, 3).map(f => {
    const span = f.oldest === f.newest ? String(f.oldest ?? "").slice(0, 10) : `${String(f.oldest ?? "").slice(0, 10)}..${String(f.newest ?? "").slice(0, 10)}`
    return `${f.file} (${f.lines}, ${span}${Array.isArray(f.movedTo) && f.movedTo.length > 0 ? `, moved to ${f.movedTo.join(", ")}` : ""})`
  })
  const more = files.length > 3 ? `, … and ${files.length - 3} more` : ""
  return `${proof?.linesMatched ?? 0} line(s) found in base history${shown.length > 0 ? `: ${shown.join(", ")}${more}` : ""}`
}

/** The coverage percentage in a `branch_gc` `verdictGuard` string
 *  (`"line coverage 80% of 50 added lines (< 95%)"`), or null when absent. */
export function lineCoveragePctOfGuard(guard) {
  const m = /line coverage\s+([\d.]+)%/i.exec(String(guard ?? ""))
  return m ? Number(m[1]) : null
}

/** `error` with the per-candidate parts — its review worktree path, branch
 *  name and tip sha, then any other full sha — replaced by placeholders, so
 *  one systemic failure hitting N candidates groups as ONE reason instead of
 *  N "distinct" ones that differ only by `…/repo-<sha>`. */
export function normalizeReviewError(error, candidate) {
  let out = String(error ?? "")
  const swap = (needle, placeholder) => {
    if (typeof needle === "string" && needle.length > 0) out = out.split(needle).join(placeholder)
  }
  swap(candidate?.reviewWorktree, "<review worktree>")
  swap(candidate?.sha, "<sha>")
  swap(candidate?.name, "<branch>")
  return out.replace(/\b[0-9a-f]{40}\b/g, "<sha>")
}

/** Distinct error messages of a tolerant fan-out's rejected items (normalized
 *  by {@link normalizeReviewError} against `reviewCandidates[index]`), most
 *  frequent first: `[{ error, count }]`. */
export function tallyReviewErrors(review, reviewCandidates) {
  const counts = new Map()
  for (const r of Array.isArray(review?.results) ? review.results : []) {
    if (r?.status !== "rejected") continue
    const error = normalizeReviewError(r.error, r.item ?? reviewCandidates?.[r.index])
    counts.set(error, (counts.get(error) ?? 0) + 1)
  }
  return [...counts].map(([error, count]) => ({ error, count })).sort((a, b) => b.count - a.count)
}

/** Shas of candidates a tolerant fan-out never started (spawn circuit
 *  breaker open) — not reviewed, which is not the same as a gap. */
function skippedShas(reviewCandidates, review) {
  const out = new Set()
  for (const r of Array.isArray(review?.results) ? review.results : []) {
    if (r?.status === "skipped") {
      const c = reviewCandidates?.[r.index]
      if (c) out.add(c.sha)
    }
  }
  return out
}

/** Candidate tips from the FIRST plan that still have no recorded verdict
 *  after the review map ran — `classifyRef` (branch-gc.ts) stamps
 *  `entry.verdict` for ANY unmerged ref with a stored verdict for its exact
 *  tip sha, regardless of `includeReviewed`, so a second plan is a cheap,
 *  accurate "did every tip get reviewed" check with no separate verdict-read
 *  tool needed. A branch-name item reviews SEVERAL tips (primary +
 *  `otherTips`), so one item can yield several gaps — one per still-missing
 *  tip. A candidate the review map never started (circuit open) is not a
 *  gap — it's reported as not reviewed. A re-review tip had a verdict before
 *  the run: it is a gap until a new verdict replaced it (`revision`). */
export function computeReviewGaps(reviewCandidates, branchGcVerifyResult, review) {
  const afterEntries = Array.isArray(branchGcVerifyResult?.plan?.entries) ? branchGcVerifyResult.plan.entries : []
  const verdictShas = new Set(afterEntries.filter(e => e.verdict).map(e => e.sha))
  const revisedShas = new Set(afterEntries.filter(e => e.verdict?.revision > 0).map(e => e.sha))
  const skipped = skippedShas(reviewCandidates, review)
  const gaps = []
  for (const c of reviewCandidates ?? []) {
    const refsBySha = new Map((c.allTips ?? [{ sha: c.sha }]).map(t => [t.sha, t.refs ?? c.refs]))
    for (const [sha, refs] of refsBySha) {
      const recorded = c.rereview ? revisedShas.has(sha) : verdictShas.has(sha)
      if (!recorded && !skipped.has(sha)) gaps.push({ name: c.name, sha, refs })
    }
  }
  return gaps
}

function countOutcomes(outcomes, result) {
  return (Array.isArray(outcomes) ? outcomes : []).filter(o => o.result === result).length
}

/** `{ key: count }` over `values`, in first-seen order. */
function tally(values) {
  const counts = {}
  for (const v of values) counts[v] = (counts[v] ?? 0) + 1
  return counts
}

function formatTally(counts) {
  return Object.entries(counts).map(([k, n]) => `${k}=${n}`).join(" ")
}

/** Per-class counts of a `worktree_gc` DRY RUN. The tool returns
 *  `{ mode: "plan", plan: GcPlanEntry[] }` — `plan` is the entry array itself
 *  (`makeWorktreeGcRunner`, packages/cli/src/commands/worktree.ts), NOT a
 *  branch_gc-style `{ plan: { entries } }` object. */
export function summarizeWorktreePlan(worktreeGcPlanResult) {
  const entries = Array.isArray(worktreeGcPlanResult?.plan) ? worktreeGcPlanResult.plan : []
  const byClass = { reclaim: 0, salvage: 0, hold: 0 }
  const holdReasons = {}
  for (const e of entries) {
    byClass[e.class] = (byClass[e.class] ?? 0) + 1
    if (e.class !== "hold") continue
    const reason = e.holdReason ?? e.heldBecause ?? "not-merged-or-dirty"
    holdReasons[reason] = (holdReasons[reason] ?? 0) + 1
  }
  return { total: entries.length, byClass, holdReasons }
}

/** Below this many worktrees a quiet pass is normal and never flagged. */
const LOW_YIELD_MIN_WORKTREES = 50
/** Share of the classified worktrees an apply is expected to remove at least. */
const LOW_YIELD_SHARE = 0.05

/** A line saying the apply removed almost nothing from a large pool, or null.
 *  A pass that keeps nearly everything still ends `done`, so without this the
 *  pool can fill a disk while every run looks healthy. */
export function lowYieldLine(summary, outcomes) {
  if (summary.total < LOW_YIELD_MIN_WORKTREES) return null
  const removed = outcomes.filter(o => o.result === "reclaimed" || o.result === "salvaged" || o.result === "removed-keep-branch").length
  if (removed >= summary.total * LOW_YIELD_SHARE) return null
  const top = Object.entries(summary.holdReasons).sort((a, b) => b[1] - a[1])[0]
  return `- **LOW YIELD**: only ${removed} of ${summary.total} worktrees removed${top ? `; most are held as \`${top[0]}\` (${top[1]})` : ""}`
}

/** The stored verdict of every review candidate, read off the verify plan
 *  (`classifyRef` stamps `entry.verdict` for any unmerged ref with a verdict
 *  for its exact tip) — one per candidate sha, so a local+remote twin counts
 *  once. */
export function collectCandidateVerdicts(reviewCandidates, branchGcVerifyResult) {
  const bySha = new Map()
  for (const e of branchGcVerifyResult?.plan?.entries ?? []) {
    if (e.verdict && !bySha.has(e.sha)) bySha.set(e.sha, e.verdict)
  }
  const out = []
  for (const c of reviewCandidates ?? []) {
    const v = bySha.get(c.sha)
    if (v) out.push({ name: c.name, sha: c.sha, triage: v.triage, agree: v.agree ?? null, pr: c.pr, cherry: c.cherry ?? null })
  }
  return out
}

/**
 * A step that must not stop the whole run (a refused `ls-remote origin`, a
 * repo with no resolvable base): the tool call runs as the only item of a
 * map with `onError: "collect"`, and this transform turns its outcome back
 * into the tool's own value. A throw becomes `{ failed: true, error }`; no
 * item at all (the step was skipped because the plan it needs failed)
 * becomes `{ skipped: true, reason }`. Either way the report lists it.
 */
export function tolerantOutcome(fan, skippedReason) {
  const first = Array.isArray(fan?.results) ? fan.results[0] : undefined
  if (!first) return { skipped: true, reason: skippedReason }
  if (first.status === "fulfilled") return first.value
  const raw = first.status === "rejected" ? first.error : first.reason
  return { failed: true, error: String(raw ?? "unknown error").slice(0, 800) }
}

/** The step's own call ceiling for a gc call that can outlast the daemon tool
 *  contract's 30 s bound (worktree_gc, branch_gc, sandbox_checkpoint_gc: a
 *  plan or apply over the largest repos). It stays under the workflow's own
 *  `timeout_ms` (600 s), so the step answers with its own timeout rather than
 *  the run being cut. */
const GC_CALL_TIMEOUT_MS = 570_000

/** One tolerant call: the tool as the only item of a collecting map over `over`. */
function tolerantToolStep(id, tool, inputs, over) {
  return {
    id: `${id}Try`,
    kind: "map",
    over,
    parallelism: 1,
    onError: "collect",
    steps: [{ id: `${id}Call`, kind: "tool", tool, inputs, timeout_ms: GC_CALL_TIMEOUT_MS }],
  }
}

/** Plan outcome every later step reads: the repo root (the branch plan's,
 *  else the checkpoint plan's, else the input) and which follow-up calls
 *  run. A failed plan skips its own verify/apply, never the other parts. */
export function gcPlanStatus(b) {
  const bg = b.steps.branchGcPlan
  const ck = b.steps.checkpointGcPlan
  const branchOk = !!bg && !bg.failed && !bg.skipped
  const checkpointOk = !!ck && !ck.failed && !ck.skipped
  return {
    repoRoot: bg?.plan?.repoRoot ?? ck?.plan?.repoRoot ?? b.input?.repoRoot,
    branchTargets: branchOk ? [true] : [],
    checkpointTargets: checkpointOk ? [true] : [],
  }
}

const TOLERANT_PARTS = [
  { step: "branchGcPlan", label: "branch gc plan", tool: "branch_gc", consequence: "no branch review, verify or apply this run" },
  { step: "checkpointGcPlan", label: "sandbox checkpoint plan", tool: "sandbox_checkpoint_gc", consequence: "no checkpoint apply this run" },
  { step: "branchGcVerify", label: "branch gc verify", tool: "branch_gc", consequence: "review gaps unknown" },
  { step: "leftoverResolve", label: "leftovers", tool: "worktree_gc", consequence: "nothing committed, pushed or opened by it is listed; the next run picks the rest up" },
  { step: "branchGcApply", label: "branch gc apply", tool: "branch_gc", consequence: "no branch deleted" },
  { step: "checkpointGcApply", label: "sandbox checkpoint apply", tool: "sandbox_checkpoint_gc", consequence: "no checkpoint ref deleted" },
]

/** Every part of the run that failed (with the tool's error) or was skipped
 *  because a plan it needs failed. Empty on a clean run. */
export function partFailures(b) {
  const out = []
  for (const part of TOLERANT_PARTS) {
    const v = b.steps?.[part.step]
    if (v?.failed) out.push({ step: part.step, label: part.label, tool: part.tool, status: "failed", error: v.error, consequence: part.consequence })
    else if (v?.skipped) out.push({ step: part.step, label: part.label, tool: part.tool, status: "skipped", error: v.reason })
  }
  return out
}

function partFailureLines(failures) {
  if (failures.length === 0) return []
  const lines = ["## Partial failures", ""]
  for (const f of failures) {
    lines.push(
      f.status === "failed"
        ? `- **${f.label}** (\`${f.tool}\`) failed: ${f.error} - ${f.consequence}`
        : `- ${f.label} skipped: ${f.error}`,
    )
  }
  lines.push("", "The other parts ran; the sections below cover what they did.", "")
  return lines
}

/** Default free-space alert threshold, in GiB (overridden by the
 *  `lowDiskFreeGb` input or the daemon config `maintain.lowDiskFreeGb`). */
export const DEFAULT_LOW_DISK_FREE_GB = 20

/** Free space on the volumes holding the repo and its plan worktrees, against
 *  the configurable low-disk threshold. Best-effort: an unreadable path is
 *  skipped and no signal never alerts. */
export function diskSpaceStatus(b) {
  const rawThreshold = b.input?.lowDiskFreeGb
  const thresholdGb =
    typeof rawThreshold === "number" && Number.isFinite(rawThreshold) && rawThreshold >= 0
      ? rawThreshold
      : DEFAULT_LOW_DISK_FREE_GB
  const paths = []
  if (typeof b.input?.repoRoot === "string" && b.input.repoRoot) paths.push(b.input.repoRoot)
  const plan = Array.isArray(b.steps?.worktreeGcPlan?.plan) ? b.steps.worktreeGcPlan.plan : []
  for (const entry of plan) if (typeof entry?.path === "string" && entry.path) paths.push(entry.path)
  let freeBytes = null
  let path = null
  let totalBytes = null
  const devices = new Set()
  for (const candidate of paths) {
    let st
    try {
      st = statSync(candidate)
    } catch {
      continue
    }
    if (devices.has(st.dev)) continue
    devices.add(st.dev)
    let fs
    try {
      fs = statfsSync(candidate)
    } catch {
      continue
    }
    const free = fs.bavail * fs.bsize
    if (freeBytes === null || free < freeBytes) {
      freeBytes = free
      path = candidate
      totalBytes = fs.blocks * fs.bsize
    }
  }
  if (freeBytes === null) return { thresholdGb, low: false, available: false }
  const freeGb = freeBytes / 1024 ** 3
  return { thresholdGb, freeGb, freeBytes, totalBytes, path, low: freeGb < thresholdGb, available: true }
}

/** Report lines for a low-disk warning; empty when space is fine or unknown. */
export function diskSpaceLines(disk) {
  if (!disk?.low) return []
  const free = typeof disk.freeGb === "number" ? disk.freeGb.toFixed(1) : "?"
  const where = disk.path ? ` on the volume holding ${disk.path}` : ""
  return [
    `**Low disk space**: ${free} GiB free${where}, below the ${disk.thresholdGb} GiB threshold — clean up worktrees or free space before the disk fills up.`,
    "",
  ]
}

export function buildReport(b) {
  const wtPlan = b.steps.worktreeGcPlan
  const bgPlan = b.steps.branchGcPlan
  const plan = bgPlan?.plan
  const summary = bgPlan?.summary
  const reviewCandidates = b.steps.reviewCandidates ?? []
  const reviewQueue = b.steps.reviewQueue ?? { queue: reviewCandidates, alreadyReviewed: 0 }
  const review = b.steps.review
  const reviewOutcome = Array.isArray(review)
    ? { succeeded: review.length, failed: 0, skipped: 0 }
    : { succeeded: 0, failed: 0, skipped: 0, ...(review ?? {}) }
  const reviewErrors = tallyReviewErrors(review, reviewCandidates)
  const records = verdictRecordsBySha(b.steps.verdictRecords)
  const gaps = b.steps.gaps ?? []
  const verdicts = collectCandidateVerdicts(reviewCandidates, b.steps.branchGcVerify)
  const applyMerged = b.input?.applyMerged === true
  // Only meaningful with applyMerged: a dry-run never deletes either way.
  const applyReviewed = applyMerged && b.input?.applyReviewed === true
  const branchGcApply = b.steps.branchGcApply
  const worktreeGcApply = b.steps.worktreeGcApply
  const applyOutcomes = Array.isArray(branchGcApply?.outcomes) ? branchGcApply.outcomes : []
  // Per distinct tip sha: a branch and its origin twin are one decision.
  const reclaimedReviewed = groupOutcomesBySha(applyOutcomes.filter(o => o.result === "deleted" && o.reclaimReason === "reviewed"))
  // Reclaimed past the line guard by the deterministic verified-pr pass: no human needed.
  const autoPassed = groupOutcomesBySha(applyOutcomes.filter(o => o.result === "deleted" && o.guard === "verified-pr"))
  // ... or by the dep-bump pass: only lockfile, changeset and dependency lines base already has at least as new.
  const autoPassedDepBump = groupOutcomesBySha(applyOutcomes.filter(o => o.result === "deleted" && o.guard === "dep-bump"))
  // ... or by the history-covered pass: every missing line was once added to the same path on base.
  const autoPassedHistory = groupOutcomesBySha(applyOutcomes.filter(o => o.result === "deleted" && o.guard === "history-covered"))
  const verifiedPrOn = b.input?.requireOperatorBelowGuard !== true
  const refusedByGuard = groupOutcomesBySha(applyOutcomes.filter(o => o.result === "refused-guard"))

  const lines = []
  lines.push(`# Repo maintenance — ${plan?.repoName ?? plan?.repoRoot ?? "unknown repo"}`)
  lines.push("")
  lines.push(...runHealthLines(b.steps.runHealth))
  lines.push(...partFailureLines(partFailures(b)))
  lines.push(...diskSpaceLines(b.steps.diskSpace))
  lines.push(...presetShadowedLines(b.steps.modelRoles))
  if (plan) {
    lines.push(`Base \`${plan.base ?? "?"}\` @ \`${(plan.baseSha ?? "").slice(0, 10)}\`${plan.anchor ? ` (anchor \`${plan.anchor.slice(0, 10)}\`)` : ""}`)
    lines.push("")
  }
  lines.push("## Worktrees")
  const wt = summarizeWorktreePlan(wtPlan)
  // The plan step is always a dry run; the header names the apply when one ran.
  const wtApplied = applyMerged && (worktreeGcApply?.mode === "apply" || Array.isArray(worktreeGcApply?.outcomes))
  if (wtApplied) {
    const wtOutcomes = Array.isArray(worktreeGcApply?.outcomes) ? worktreeGcApply.outcomes : []
    lines.push(
      `- mode: \`apply\` - ${wt.total} worktree(s) classified by the plan, ${wtOutcomes.length} apply outcome(s)` +
        (wtOutcomes.length > 0 ? `: ${formatTally(tally(wtOutcomes.map(o => o.result)))}` : ""),
    )
    const lowYield = lowYieldLine(wt, wtOutcomes)
    if (lowYield) lines.push(lowYield)
  } else {
    lines.push(`- mode: \`${wtPlan?.mode ?? "plan"}\` — ${wt.total} worktree(s) classified`)
  }
  lines.push(`- reclaim=${wt.byClass.reclaim} salvage=${wt.byClass.salvage} hold=${wt.byClass.hold}`)
  if (wt.byClass.hold > 0) lines.push(`- hold reasons: ${formatTally(wt.holdReasons)}`)
  lines.push("")
  lines.push("## Branches")
  if (bgPlan?.failed) lines.push(`- skipped: \`branch_gc\` failed (${bgPlan.error})`)
  if (plan?.remoteFreshness && plan.remoteFreshness.fresh === false) {
    lines.push(`- every remote ref held (\`stale-remote-refs\`): ${plan.remoteFreshness.reason ?? "remote-tracking refs are stale"}`)
  }
  // A local branch and its remote twin are ONE branch with two refs: headline
  // distinct names, then the per-kind ref counts.
  const distinct = distinctBranchCounts(bgPlan)
  if (distinct) {
    const dc = distinct.byClass
    lines.push(`- ${distinct.branches} branches (${distinct.refs} refs): reclaim=${dc.reclaim} review=${dc.review} hold=${dc.hold}`)
    const unmerged = distinct.byStatus?.unmerged ?? 0
    if (unmerged > 0) lines.push(`- unmerged: ${unmerged} branches (${refsWithStatus(summary, "unmerged")} refs)`)
    lines.push("- refs per kind:")
  }
  for (const kind of plan?.scopes ?? []) {
    const c = summary?.byClass?.[kind]
    if (!c) continue
    lines.push(`${distinct ? "  " : ""}- **${kind}**: reclaim=${c.reclaim} review=${c.review} hold=${c.hold}`)
  }
  if (plan?.otherRemoteRefs) lines.push(`- (${plan.otherRemoteRefs} ref(s) of other configured remotes left alone)`)
  lines.push("")
  lines.push("## Sandbox checkpoints")
  const ckPlan = b.steps.checkpointGcPlan
  const ckSummary = ckPlan?.summary
  if (ckPlan?.failed) {
    lines.push(`- skipped: \`sandbox_checkpoint_gc\` failed (${ckPlan.error})`)
  } else {
    lines.push(`- ${ckSummary?.total ?? 0} \`agentproto-checkpoint/*\` ref(s) classified`)
    lines.push(`- safe=${ckSummary?.safe ?? 0} keep=${ckSummary?.keep ?? 0} unknown=${ckSummary?.unknown ?? 0}`)
  }
  if (ckPlan?.plan?.prCheckAvailable === false) {
    lines.push(`- PR check unavailable (${ckPlan.plan.prCheckReason ?? "unknown"}) — content tiers still applied`)
  }
  lines.push("")
  lines.push(`## Review (${reviewCandidates.length} candidate(s) this run)`)
  const backlog = reviewQueue.queue.length - reviewCandidates.length
  const rereviewQueued = reviewQueue.rereviewQueued ?? 0
  const rereviewed = reviewCandidates.filter(c => c.rereview)
  lines.push(
    `- queue: ${reviewQueue.queue.length - rereviewQueued} unreviewed tip(s)` +
      (rereviewQueued > 0 ? ` then ${rereviewQueued} re-review(s)` : "") +
      `, newest first — ${reviewCandidates.length} picked for this run` +
      (backlog > 0 ? `, not reviewed this run (${backlog}) — raise \`maxReviews\` or let the next run take them` : "") +
      (reviewQueue.alreadyReviewed > 0 ? `; ${reviewQueue.alreadyReviewed} tip(s) already carry a verdict from an earlier run` : ""),
  )
  const queuedOf = kind => reviewQueue.queue.filter(c => c.rereviewKind === kind).length
  const uncitedQueued = queuedOf("uncited")
  const salvageQueued = queuedOf("salvage")
  const rereviewedOf = kind => rereviewed.filter(c => c.rereviewKind === kind)
  if (uncitedQueued > 0) {
    const done = rereviewedOf("uncited")
    lines.push(
      `- re-reviewed ${done.length} of ${uncitedQueued} tip(s) whose stored superseded verdict agreed but cites no PR, ` +
        `under the ${plan?.minLineCoverage ?? DEFAULT_MIN_LINE_COVERAGE}% line guard: only the verified-pr pass can reclaim them and it needs a cited merged PR, ` +
        "so each reviewer was asked to cite it in `landedIn` or change the verdict (once per tip; unreviewed tips go first)" +
        (done.length > 0 ? `: ${formatNameList(done.map(c => c.name))}` : ""),
    )
  }
  if (salvageQueued > 0) {
    const done = rereviewedOf("salvage")
    lines.push(
      `- re-reviewed ${done.length} of ${salvageQueued} salvage tip(s) whose base gained more than ${b.input?.salvageRereviewMoved ?? DEFAULT_SALVAGE_REREVIEW_MOVED} commits since the verdict ` +
        "(once per tip; unreviewed tips go first)" +
        (done.length > 0 ? `: ${formatNameList(done.map(c => c.name))}` : ""),
    )
  }
  lines.push(
    `- reviewer agent turns: ${reviewOutcome.succeeded} ok, ${reviewOutcome.failed} failed` +
      (reviewOutcome.skipped > 0 ? `, ${reviewOutcome.skipped} not started` : ""),
  )
  if (reviewOutcome.circuitOpen) {
    lines.push(
      `- **review stopped early — spawn circuit open** after repeated spawn failures; ` +
        `${reviewOutcome.skipped} candidate(s) not reviewed this run. First error: ${reviewOutcome.circuitOpen.error}`,
    )
  }
  if (reviewErrors.length > 0) {
    lines.push(`- failure reasons (${reviewErrors.length} distinct):`)
    for (const { error, count } of reviewErrors.slice(0, REPORT_LIST_CAP)) {
      lines.push(`  - ${count}× ${error.length > 300 ? `${error.slice(0, 300)}…` : error}`)
    }
    if (reviewErrors.length > REPORT_LIST_CAP) lines.push(moreLine("  ", reviewErrors.length, "the run output's `review.results`"))
  }
  if (verdicts.length > 0) {
    lines.push(`- verdicts: ${formatTally(tally(verdicts.map(v => v.triage)))} (deletion agreed on ${verdicts.filter(v => v.agree === true).length})`)
  }
  const salvage = verdicts.filter(v => v.triage === "salvage")
  if (salvage.length > 0) {
    lines.push(`- **salvage: next action in "Salvage follow-up"**: ${formatNameList(salvage.map(v => v.name), REPORT_LIST_CAP, "the run output's `verdictRecords`")}`)
  }
  const salvageItems = buildSalvageFollowUp(b.steps.branchGcVerify?.plan?.entries, {
    nowMs: b.input?.nowMs,
    staleDays: b.input?.salvageStaleDays,
  })
  const heldVerdicts = b.input?.reviewHeldWorktrees === false ? [] : heldWorktreeVerdicts(b.steps.branchGcVerify, wtPlan)
  // Held worktrees get their line in their own section below.
  const heldNames = new Set(heldVerdicts.map(v => v.name))
  const branchVerdicts = verdicts.filter(v => !heldNames.has(v.name))
  if (branchVerdicts.length > 0) {
    lines.push("- verdict reasons (one line per verdict: branch, PR state, git cherry, reviewer's reason):")
    for (const v of branchVerdicts.slice(0, REPORT_LIST_CAP)) lines.push(`  ${verdictLine(v, records.get(v.sha))}`)
    if (branchVerdicts.length > REPORT_LIST_CAP) lines.push(moreLine("  ", branchVerdicts.length, "the run output's `verdictRecords`"))
  }
  if (salvageItems.length > 0) {
    const nStale = salvageItems.filter(i => i.action === "stale-salvage").length
    lines.push(`- salvage verdicts: ${salvageItems.length - nStale} pr-candidate, ${nStale} stale-salvage (see "Salvage follow-up")`)
  }
  if (gaps.length > 0) {
    lines.push(`- **${gaps.length} branch(es) with no recorded verdict** (after a same-session re-prompt and a large-model retry; full list in the run output's \`gaps\`): ${formatNameList(gaps.map(g => g.name))}`)
  } else if (reviewCandidates.length > 0 && reviewOutcome.skipped === 0) {
    lines.push("- every review candidate has a recorded verdict")
  }
  if (heldVerdicts.length > 0) {
    lines.push("")
    lines.push(`## Held worktrees reviewed (${heldVerdicts.length})`)
    lines.push(
      "Idle, clean worktrees whose branch isn't provably merged — gc holds them; the reviewer's verdict says whether they can go. " +
        (applyReviewed
          ? "`applyReviewed` is true: worktree_gc re-checked each agreed one (same tip, clean, idle, no open PR, agreeing stored verdict) and removed the worktree only; the branch is left to branch_gc's line-coverage guard."
          : "Removal is manual and removes the worktree only (`--keep-branch`); the branch is left to branch_gc's line-coverage guard. `applyReviewed: true` (with `applyMerged: true`) removes them in-run."),
    )
    const wtApplyByPath = new Map(
      (Array.isArray(worktreeGcApply?.outcomes) ? worktreeGcApply.outcomes : []).map(o => [o.path, o]),
    )
    for (const v of heldVerdicts.slice(0, REPORT_LIST_CAP)) {
      lines.push(verdictLine(v, records.get(v.sha), { applied: applyReviewed, outcome: wtApplyByPath.get(v.path) }))
    }
    if (heldVerdicts.length > REPORT_LIST_CAP) lines.push(moreLine("", heldVerdicts.length, "the run output's `verdictRecords`"))
  }
  lines.push(
    ...salvageFollowUpLines(salvageItems, {
      staleDays: b.input?.salvageStaleDays,
      repoRoot: plan?.repoRoot,
      base: b.steps.branchGcVerify?.plan?.base ?? plan?.base,
      draftPrs: openDraftPrsEnabled(b),
      draftOutcomes: draftPrOutcomes(b),
    }),
  )
  lines.push(...leftoverLines(b))
  lines.push("")
  lines.push("## Apply")
  if (!applyMerged) {
    lines.push("- `applyMerged` is false — dry run only, nothing was deleted.")
  } else {
    lines.push(
      `- branch_gc: ${countOutcomes(branchGcApply?.outcomes, "deleted")} deleted, ` +
        `${countOutcomes(branchGcApply?.outcomes, "failed")} failed` +
        `${branchGcApply?.restoreLog ? ` — restore log: ${branchGcApply.restoreLog}` : ""}`,
    )
    const wtOutcomes = Array.isArray(worktreeGcApply?.outcomes) ? worktreeGcApply.outcomes : []
    lines.push(`- worktree_gc: ${wtOutcomes.length} outcome(s)${wtOutcomes.length > 0 ? ` — ${formatTally(tally(wtOutcomes.map(o => o.result)))}` : ""}`)
    const ckApply = b.steps.checkpointGcApply
    const ckCounts = ckApply?.applySummary
    lines.push(
      `- sandbox_checkpoint_gc: ${ckCounts?.deleted ?? countOutcomes(ckApply?.outcomes, "deleted")} deleted, ` +
        `${ckCounts?.skipped ?? countOutcomes(ckApply?.outcomes, "skipped-keep")} skipped, ` +
        `${ckCounts?.failed ?? countOutcomes(ckApply?.outcomes, "failed")} failed`,
    )
    if (applyReviewed) {
      lines.push(
        `- reviewed: ${reclaimedReviewed.length} reclaimed (includeReviewed true` +
          `${autoPassed.length > 0 ? `; ${autoPassed.length} of them past the line guard by verified-pr` : ""}` +
          `${autoPassedDepBump.length > 0 ? `; ${autoPassedDepBump.length} past the line guard by dep-bump` : ""}` +
          `${autoPassedHistory.length > 0 ? `; ${autoPassedHistory.length} past the line guard by history-covered` : ""}), ` +
          `${refusedByGuard.length} refused by the line-coverage guard`,
      )
    } else {
      lines.push("- only `reclaim`-class refs were touched — `includeReviewed` was false, so no reviewed-but-agreed branch was reclaimed by this run.")
    }
  }
  lines.push("")
  lines.push("## Reviewed branches")
  if (applyReviewed) {
    lines.push(
      "`applyReviewed` is true — `branch_gc` applied with `includeReviewed: true`: a `review`-class " +
        "branch was reclaimed only when its stored verdict agreed AND the deterministic line-coverage " +
        "guard (default 95%) did not refuse it" +
        (verifiedPrOn
          ? ", or the verified-pr pass proved it: a superseded verdict whose cited PR the forge confirms merged into base, with every uncovered file explained."
          : ". `requireOperatorBelowGuard` is true: the verified-pr pass was off, so only an operator approval gets a tip past the guard."),
    )
    if (reclaimedReviewed.length > 0) {
      lines.push(
        `- reclaimed (${reclaimedReviewed.length}): ${formatTipList(reclaimedReviewed, REPORT_LIST_CAP, "the run output's `branchGcApply.outcomes`")}`,
      )
    } else {
      lines.push("- reclaimed: none")
    }
    if (refusedByGuard.length > 0) {
      lines.push(
        `- reviewer agreed, refused by the line guard: ${refusedByGuard.length} — see the ` +
          "\"Human decision queue\" section below",
      )
    } else {
      lines.push("- reviewer agreed, refused by the line guard: none")
    }
  } else {
    lines.push(
      "Recording a verdict via `branch_gc_verdict` never reclaims a branch by itself, and this run " +
        "did not opt in: set `applyReviewed: true` (with `applyMerged: true`) to apply agreed verdicts. " +
        "`branch_gc` then enforces its line-coverage guard (default 95%) and refuses an approval below it.",
    )
  }
  if (applyReviewed && autoPassed.length > 0) {
    lines.push("")
    lines.push(`## Auto-passed by verified-pr (${autoPassed.length})`)
    lines.push(
      "Below the line guard, but reclaimed without a human: the forge confirmed the cited PR merged into base " +
        "and every file with uncovered lines is explained. Restorable from the restore log above.",
    )
    for (const g of autoPassed) {
      const proof = g.outcome.verifiedPr
      const prs = (proof?.prs ?? []).map(n => `#${n}`).join(", ") || "?"
      lines.push(`- ${tipLabel(g)} - PR ${prs} - ${verifiedPrWhy(proof)}`)
    }
  }
  if (applyReviewed && autoPassedDepBump.length > 0) {
    lines.push("")
    lines.push(`## Auto-passed by dep-bump (${autoPassedDepBump.length})`)
    lines.push(
      "Below the line guard, but reclaimed without a human: every added line is in pnpm-lock.yaml or a .changeset/*.md, " +
        "or is a package.json dependency spec (or version) base already declares at an equal or higher lower bound. " +
        "Restorable from the restore log above.",
    )
    for (const g of autoPassedDepBump) lines.push(`- ${tipLabel(g)} - ${depBumpWhy(g.outcome.depBump)}`)
  }
  if (applyReviewed && autoPassedHistory.length > 0) {
    lines.push("")
    lines.push(`## Auto-passed by history-covered (${autoPassedHistory.length})`)
    lines.push(
      "Below the line guard, but reclaimed without a human: every added line not on base's tip was added to the same path " +
        "(or the path base moved it to) by a commit in base's history, and no line base still has is deleted. " +
        "Restorable from the restore log above.",
    )
    for (const g of autoPassedHistory) lines.push(`- ${tipLabel(g)} - ${historyCoveredWhy(g.outcome.historyCovered)}`)
  }
  // The one list a human must decide on: never capped, lowest line coverage
  // (most unmerged work) first, unknown coverage last. With applyReviewed it
  // is the apply's guard refusals; otherwise the agreed verdicts under the
  // guard, so a dry run ends in the same ready-to-run approval script.
  const approvalQueue = operatorApprovalQueue(b)
  if (approvalQueue.length > 0) {
    lines.push("")
    if (applyReviewed) {
      lines.push(`## Human decision queue — reviewer agreed, refused by line guard (${approvalQueue.length})`)
      lines.push(
        "The reviewer's `gate.agree` was an honest safety judgement, not a policy decision. " +
          "`branch_gc` refused it deterministically because line coverage was below the guard" +
          (verifiedPrOn ? " and none of the verified-pr, dep-bump and history-covered passes could prove it (each row says why)" : "") +
          "; " +
          "these are for a human to decide, NOT evidence that the reviewer said the work was unsafe.",
      )
    } else {
      lines.push(`## Human decision queue - reviewer agreed, under the line guard (${approvalQueue.length})`)
      lines.push(
        "This run did not apply reviewed verdicts. These tips' stored verdict agreed to delete them, but their line coverage " +
          `is under the ${plan?.minLineCoverage ?? DEFAULT_MIN_LINE_COVERAGE}% guard, so \`applyReviewed\` refuses them ` +
          (verifiedPrOn ? "unless the verified-pr, dep-bump or history-covered pass proves one at apply time" : "without an operator approval") +
          "; these are for a human to decide, NOT evidence that the reviewer said the work was unsafe.",
      )
    }
    for (const g of approvalQueue) {
      lines.push(
        decisionQueueLine(g, g.pct, tipEvidenceOf(g.sha, b.steps.branchGcVerify, wtPlan), records.get(g.sha)) +
          (g.outcome.verifiedPrRefusal ? ` - verified-pr refused: ${g.outcome.verifiedPrRefusal}` : "") +
          (g.outcome.depBumpRefusal ? ` - dep-bump refused: ${g.outcome.depBumpRefusal}` : "") +
          (g.outcome.historyRefusal ? ` - history refused: ${g.outcome.historyRefusal}` : ""),
      )
    }
    const saved = b.steps.approvalScript
    const script =
      typeof saved?.content === "string"
        ? saved.content
        : operatorApprovalScript(approvalQueue, {
            repoRoot: plan?.repoRoot,
            repoName: plan?.repoName,
            base: b.steps.branchGcVerify?.plan?.base ?? plan?.base,
            minLineCoverage: plan?.minLineCoverage,
            nowMs: typeof b.input?.nowMs === "number" ? b.input.nowMs : Date.now(),
          })
    lines.push("")
    lines.push(...operatorApprovalHowTo(script, saved))
  }
  return lines.join("\n")
}

/** The human-readable reason from a `transmit_message` rejection: its
 *  `unwrapDispatchResult` error is the tool's own JSON payload, so prefer the
 *  `error`/`blocked_reason` field over the raw string when it parses. */
function notifySkipReason(error) {
  const raw = String(error ?? "unknown")
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.error === "string" && parsed.error) return parsed.error
      if (typeof parsed.blocked_reason === "string" && parsed.blocked_reason) return parsed.blocked_reason
    }
  } catch {
    // Not the tool's JSON payload — fall back to the raw message.
  }
  return raw
}

export default {
  name: "Repo Maintenance",
  id: "maintain",
  description:
    "Plan worktree_gc + branch_gc, fan a review agent out over up to " +
    "`maxReviews` unreviewed branch candidates, newest first (small model for " +
    "a small residual, large model otherwise), verify every candidate got a " +
    "verdict, optionally apply " +
    "(reclaim-only) worktree/branch gc, and report — plus an operator " +
    "notification when `notify` is set.",
  version: "0.1.0",
  // A run a daemon restart interrupts is retried at the next boot: every plan
  // step is a dry run, reviews only record verdicts, and every apply step
  // re-classifies each entry right before touching it.
  resumeOnRestart: true,
  inputs: {
    repoRoot: { type: "string", description: "Absolute path to the git repo. Wins over `workspaceSlug`." },
    workspaceSlug: { type: "string", description: "Workspace slug. The active workspace when both are omitted." },
    applyMerged: { type: "boolean", description: "Execute branch_gc/worktree_gc (reclaim-class only) after review. Default false.", default: false },
    applyReviewed: { type: "boolean", description: "With `applyMerged`: also reclaim `review`-class branches whose stored verdict agreed (`branch_gc` includeReviewed true), and remove the worktree (keeping the branch) of each reviewed held worktree whose verdict agreed, re-checked by worktree_gc first; that branch then goes through the same branch_gc rung. branch_gc refuses an approval below its line-coverage guard (default 95%). Default false.", default: false },
    requireOperatorBelowGuard: { type: "boolean", description: "With `applyReviewed`: turn `branch_gc`'s verified-pr pass off, so a verdict under the line-coverage guard is only reclaimed after an operator approval. By default that pass reclaims a superseded verdict whose cited PR the forge confirms merged into base when every file with uncovered lines is touched by that PR, a consumed `.changeset/*.md`, or a path base deleted or moved after that PR merged. Default false.", default: false },
    reviewModelSmall: { type: "string", description: `Model for a review candidate with residualFileCount <= 3. Default: the \`${ROLE_REVIEW_SMALL}\` model role (repo agentproto.json \`models\` > daemon config \`models\` > built-in).` },
    reviewPreset: { type: "string", description: "Model role preset for this run (opus, sonnet, haiku, go-free, free-sonnet — see `model_roles`). Default: the daemon's `modelRolePreset`, else the built-in roles. `reviewModelSmall`/`reviewModelLarge` still win." },
    reviewModelLarge: { type: "string", description: `Model for a review candidate with residualFileCount > 3, and the retry reviewer. Default: the \`${ROLE_REVIEW_LARGE}\` model role (repo agentproto.json \`models\` > daemon config \`models\` > built-in).` },
    reviewProfileSmall: { type: "string", description: "Named auth profile for the `reviewModelSmall` reviewer (its spawn's `access.profileRef`). Ignored without `reviewModelSmall`." },
    reviewProfileLarge: { type: "string", description: "Named auth profile for the `reviewModelLarge` reviewer and the retry reviewer. Ignored without `reviewModelLarge`." },
    maxReviews: { type: "number", description: `Most review candidates to review this run — newest tip first, then the larger residual. The rest are reported as not reviewed this run; tips with a stored verdict are not reviewed again (except the one-time \`rereviewUncited\` re-reviews, which count against this cap and come after every unreviewed tip), so daily runs walk the backlog. Default ${DEFAULT_MAX_REVIEWS}.`, default: DEFAULT_MAX_REVIEWS },
    rereviewUncited: { type: "boolean", description: "Re-review, once per tip, a tip whose stored verdict says superseded (triage and gate), agreed, cites no PR (no `landedIn`, no `#N` in gate.reason/evidence) and sits under branch_gc's line-coverage guard: the verified-pr pass cannot reclaim it without a cited PR. The reviewer is asked to find and cite the merged PR that landed the work, or change the verdict. Re-reviews count against `maxReviews` and are queued after every unreviewed tip (newest first). A tip whose stored verdict already replaced an earlier one (`revision` in the store) is never picked, so a re-review that again cites no PR is not repeated. Off when `requireOperatorBelowGuard` is true. Default true.", default: true },
    maxEmptyTurnShare: { type: "number", description: `Mark the run \`failed\` (not \`done\`) when more than this share (0..1) of the reviewer turns it started end with an empty turn, commonly an auth failure or an invalid model id. The report then names the model role, model, adapter and profile. Default ${DEFAULT_MAX_EMPTY_TURN_SHARE}.`, default: DEFAULT_MAX_EMPTY_TURN_SHARE },
    probeReviewer: { type: "boolean", description: "Before the review fan-out, run one cheap probe turn on each review model role the queue needs (same model, adapter and profile as the real turns). A failing probe aborts the run early, as failed, without reviewing anything. Default true.", default: true },
    rereviewSalvage: { type: "boolean", description: `Re-review, once per tip, a tip whose stored verdict is salvage when base gained more than \`salvageRereviewMoved\` commits since the verdict was recorded (verdicts are keyed by sha only, so a verdict on an old base is otherwise never checked). Counts against \`maxReviews\`, after every unreviewed tip. Default true.`, default: true },
    salvageRereviewMoved: { type: "number", description: `Base commits since a salvage verdict that trigger its re-review. Default ${DEFAULT_SALVAGE_REREVIEW_MOVED}.`, default: DEFAULT_SALVAGE_REREVIEW_MOVED },
    salvageStaleDays: { type: "number", description: `A salvage verdict older than this many days is reported as \`stale-salvage\` (re-review or abandon, with its age), a newer one as \`pr-candidate\` (with the reviewer's proposed PR title, clean/conflict merge status and the \`gh pr create\` command that opens it). Nothing is deleted; no PR is opened unless \`openDraftPrs\` is on. Default ${DEFAULT_SALVAGE_STALE_DAYS}.`, default: DEFAULT_SALVAGE_STALE_DAYS },
    openDraftPrs: { type: "boolean", description: `Open each \`pr-candidate\` already on the remote with no open PR as a DRAFT PR (\`gh pr create --draft\` in the repo, with the reviewer's proposed title). A local-only branch is never pushed by the run. Unset: the daemon config \`${OPEN_DRAFT_PRS_CONFIG_KEY}\`, default false.` },
    resolveLeftovers: { type: "boolean", description: "With `applyMerged`: settle what stopped sessions left behind, once quiet for 1 to 48 h depending on how the last session ended (or for the repo's `gc.minIdleHours` when set). Uncommitted changes and detached commits are committed on a branch, locally, for the next run's review. A `salvage` tip is pushed (never unpushed work to a public repo, never a possible secret), opened as a draft PR, and its worktree removed; the branch stays. Anything doubtful is left untouched and listed under \"Needs your answer\". Replaces the `openDraftPrs` pass. Default false.", default: false },
    maxDraftPrs: { type: "number", description: `With \`resolveLeftovers\`: most draft PRs opened per run. The rest wait for the next one. Default ${DEFAULT_MAX_DRAFT_PRS}.`, default: DEFAULT_MAX_DRAFT_PRS },
    reviewHeldWorktrees: { type: "boolean", description: `Also review branches held only because they're checked out in an idle, clean linked worktree with no open PR (tip ≥ ${HELD_WORKTREE_MIN_AGE_DAYS}d old). When the reviewer agreed, the worktree (never its branch) goes: with \`applyMerged\` + \`applyReviewed\`, worktree_gc removes it after re-checking it (same tip, clean, idle, no open PR, agreeing stored verdict) and the report gives each outcome; otherwise the report prints \`agentproto worktree rm <path> --keep-branch\`. Either way the branch is then judged by branch_gc's line-coverage guard. Default true.`, default: true },
    notify: {
      type: "object",
      description:
        "Optional operator notification target (`{ provider?, alias?, address?, source? }`) to notify with the report when set. " +
        "Omit for no notification. `provider` defaults to `telegram` (the daemon's own bot token); `agentpush` is the only other implemented provider. " +
        "`alias` picks the imported MCP alias (agentpush) or bot-token alias (telegram). `address` is the recipient (telegram chat id / agentpush contact_ref). " +
        "`source` is agentpush's channel (required for agentpush) and is ignored by telegram. " +
        "The legacy `channel` field: `channel: telegram|agentpush` names the provider, any other value is the agentpush channel.",
    },
    lowDiskFreeGb: { type: "number", description: `Alert through \`notify\` when free space on the repo/worktree volume drops below this many GiB. Unset: the daemon config \`maintain.lowDiskFreeGb\`, default ${DEFAULT_LOW_DISK_FREE_GB}.` },
  },
  outputs: {},
  steps: [
    {
      id: "modelRoles",
      kind: "tool",
      tool: "model_roles",
      inputs: {
        repoRoot: "$input.repoRoot",
        workspaceSlug: "$input.workspaceSlug",
        roles: [ROLE_REVIEW_SMALL, ROLE_REVIEW_LARGE],
        preset: "$input.reviewPreset",
        // `{ model, profile }`: model_roles drops an entry with no model, so
        // a profile alone never overrides anything.
        inputs: {
          [ROLE_REVIEW_SMALL]: { model: "$input.reviewModelSmall", profile: "$input.reviewProfileSmall" },
          [ROLE_REVIEW_LARGE]: { model: "$input.reviewModelLarge", profile: "$input.reviewProfileLarge" },
        },
      },
    },
    {
      id: "worktreeGcPlan",
      kind: "tool",
      tool: "worktree_gc",
      // `wait: true` — without it worktree_gc returns `{ jobId, status:
      // "running" }` after its 25 s default `waitMs`, and on a repo with
      // dozens of worktrees the report would count 0 classified. branch_gc
      // already blocks by default.
      // That call is bounded by the daemon tool contract (30 s) unless the
      // step says otherwise, and a plan over the largest repos outlasts it
      // ("tool 'worktree_gc' timed out after 30000 ms"): GC_CALL_TIMEOUT_MS
      // is this step's own call ceiling.
      timeout_ms: GC_CALL_TIMEOUT_MS,
      inputs: { repoRoot: "$input.repoRoot", workspaceSlug: "$input.workspaceSlug", apply: false, wait: true },
    },
    {
      // The one item of each tolerant plan map below: a failed branch or
      // checkpoint plan must not stop the worktree gc or the report.
      id: "planTargets",
      kind: "transform",
      compute: () => [true],
    },
    // `full: true`: the review queue reads every entry with its reviewer
    // fields (coverage, residualFiles, lineCoverage, cherry), which the
    // tool's compact, paged default leaves out. No `base`: branch_gc takes
    // the remote's default branch (`origin/HEAD`) and fails with a clear
    // `no base` reason, reported, when a repo has none.
    tolerantToolStep(
      "branchGcPlan",
      "branch_gc",
      { repoRoot: "$input.repoRoot", workspaceSlug: "$input.workspaceSlug", apply: false, includeReviewed: false, full: true },
      "$steps.planTargets",
    ),
    {
      id: "branchGcPlan",
      kind: "transform",
      compute: b => tolerantOutcome(b.steps.branchGcPlanTry),
    },
    // Always a dry run: the plan classifies the stale
    // `agentproto-checkpoint/*` refs; only checkpointGcApply deletes.
    tolerantToolStep(
      "checkpointGcPlan",
      "sandbox_checkpoint_gc",
      { repoRoot: "$input.repoRoot", workspaceSlug: "$input.workspaceSlug", apply: false, wait: true },
      "$steps.planTargets",
    ),
    {
      id: "checkpointGcPlan",
      kind: "transform",
      compute: b => tolerantOutcome(b.steps.checkpointGcPlanTry),
    },
    {
      id: "gcPlanStatus",
      kind: "transform",
      compute: b => gcPlanStatus(b),
    },
    {
      id: "reviewQueue",
      kind: "transform",
      compute: b =>
        buildReviewQueue(b.steps.branchGcPlan, b.steps.worktreeGcPlan, {
          reviewHeldWorktrees: b.input?.reviewHeldWorktrees !== false,
          // A cited PR only helps through the verified-pr pass: off with it.
          rereviewUncited: b.input?.rereviewUncited !== false && b.input?.requireOperatorBelowGuard !== true,
          rereviewSalvage: b.input?.rereviewSalvage !== false,
          salvageRereviewMoved: b.input?.salvageRereviewMoved,
        }),
    },
    {
      id: "reviewCandidatesPlanned",
      kind: "transform",
      compute: b =>
        (b.steps.reviewQueue?.queue ?? [])
          .slice(0, reviewCap(b.input))
          .map(c => ({ ...c, reviewWorktree: reviewWorktreePath(b.steps.branchGcPlan?.plan?.repoName, c.sha) })),
    },
    {
      id: "reviewProbeTargets",
      kind: "transform",
      compute: b => reviewProbeTargets(b),
    },
    {
      // Pre-flight: one trivial turn per model role the queue will use, on the
      // same model/adapter/profile as the real turns. Tolerant: the verdict is
      // read by `reviewProbeHealth`, which names the role.
      id: "reviewProbe",
      kind: "map",
      over: "$steps.reviewProbeTargets",
      parallelism: 1,
      onError: "collect",
      steps: [
        {
          id: "reviewProbeTurn",
          kind: "agent",
          agent: { ref: REVIEWER_REF },
          cwd: "$item.cwd",
          prompt: PROBE_PROMPT,
          model: b => b.item?.model || undefined,
          adapter: b => b.item?.adapter || undefined,
          access: b => (b.item?.profile ? { profileRef: b.item.profile } : undefined),
          route: b => b.item?.route || undefined,
        },
      ],
    },
    {
      id: "reviewProbeHealth",
      kind: "transform",
      compute: b => reviewProbeHealth(b),
    },
    {
      // The candidates the review map runs: none when the probe failed.
      id: "reviewCandidates",
      kind: "transform",
      compute: b => reviewCandidatesToRun(b),
    },
    {
      id: "reviewWorktreePaths",
      kind: "transform",
      compute: b => (b.steps.reviewCandidates ?? []).map(c => c.reviewWorktree),
    },
    {
      id: "review",
      kind: "map",
      over: "$steps.reviewCandidates",
      parallelism: 4,
      onError: "collect",
      steps: [
        REVIEW_WORKTREE("reviewWorktreeAdd", "add"),
        {
          id: "reviewOne",
          kind: "agent",
          agent: { ref: REVIEWER_REF },
          cwd: REVIEWER_CWD,
          prompt: REVIEW_PROMPT,
          model: b => reviewModel(b, reviewRole(b)),
          adapter: b => reviewAdapter(b, reviewRole(b)),
          access: b => reviewAccess(b, reviewRole(b)),
          route: b => reviewRoute(b, reviewRole(b)),
        },
        // A reviewer can end its turn announcing calls it never made. Check
        // the store for EVERY tip of this item (the per-tip map below); if
        // any is missing, re-prompt the same session once, then retry once
        // with a fresh large-model reviewer. Only a tip still missing after
        // that is a gap (see `gaps`). Every `when` below reads the step right
        // before it — map items share one `$steps` namespace, and only the
        // immediate predecessor's value is guaranteed to be this item's.
        VERDICT_CHECK_MAP("verdictCheck"),
        VERDICT_NEEDS("needsNudge", "verdictCheck"),
        {
          id: "needsNudgeBranch",
          kind: "branch",
          branches: [{ when: "$item.verdictMissing", next: "nudge" }],
          join: "reviewSettled",
        },
        {
          id: "nudge",
          kind: "agent",
          // The session THIS item's `reviewOne` spawned (the host labels a
          // fan-out spawn `<stepId>[<index>]`).
          sessionRef: "reviewOne[{{index}}]",
          prompt: NUDGE_PROMPT,
        },
        VERDICT_CHECK_MAP("verdictCheckAfterNudge"),
        VERDICT_NEEDS("needsLargeRetry", "verdictCheckAfterNudge"),
        {
          id: "needsLargeRetryBranch",
          kind: "branch",
          branches: [{ when: "$item.verdictMissing", next: "reviewRetryLarge" }],
        },
        {
          id: "reviewRetryLarge",
          kind: "agent",
          agent: { ref: REVIEWER_REF },
          cwd: REVIEWER_CWD,
          prompt:
            REVIEW_PROMPT +
            "\n\nA previous reviewer of this branch ended its turn without recording a verdict. " +
            "Recording the verdict with branch_gc_verdict IS the deliverable — do not end your turn without it.",
          model: b => reviewModel(b, ROLE_REVIEW_LARGE),
          adapter: b => reviewAdapter(b, ROLE_REVIEW_LARGE),
          access: b => reviewAccess(b, ROLE_REVIEW_LARGE),
          route: b => reviewRoute(b, ROLE_REVIEW_LARGE),
        },
        {
          id: "reviewSettled",
          kind: "transform",
          compute: b => ({ name: b.item?.name, sha: b.item?.sha }),
        },
        REVIEW_WORKTREE("reviewWorktreeRemove", "remove"),
      ],
    },
    {
      // A failed item never reached its own remove — clear every review
      // worktree before anything re-plans or gc's worktrees.
      id: "reviewCleanup",
      kind: "tool",
      tool: "branch_gc_review_worktree",
      inputs: { repoRoot: "$steps.gcPlanStatus.repoRoot", workspaceSlug: "$input.workspaceSlug", action: "remove", paths: "$steps.reviewWorktreePaths" },
    },
    // `full: true`: same reason as branchGcPlan. Skipped when that plan failed.
    tolerantToolStep(
      "branchGcVerify",
      "branch_gc",
      { repoRoot: "$input.repoRoot", workspaceSlug: "$input.workspaceSlug", apply: false, includeReviewed: false, full: true },
      "$steps.gcPlanStatus.branchTargets",
    ),
    {
      id: "branchGcVerify",
      kind: "transform",
      compute: b => tolerantOutcome(b.steps.branchGcVerifyTry, "the branch gc plan failed"),
    },
    {
      // Report-only next action for every salvage verdict (after review, so
      // verdicts recorded or replaced this run count).
      id: "salvageFollowUp",
      kind: "transform",
      compute: b =>
        buildSalvageFollowUp(b.steps.branchGcVerify?.plan?.entries, {
          nowMs: b.input?.nowMs,
          staleDays: b.input?.salvageStaleDays,
        }),
    },
    {
      // The draft PR pass is opt-in: read `maintain.salvage.openDraftPrs`
      // unless the `openDraftPrs` input decides it.
      id: "draftPrConfigTargets",
      kind: "transform",
      compute: b => (typeof b.input?.openDraftPrs === "boolean" ? [] : [true]),
    },
    {
      // Tolerant: a config that cannot be read leaves the pass off.
      id: "draftPrConfig",
      kind: "map",
      over: "$steps.draftPrConfigTargets",
      parallelism: 1,
      onError: "collect",
      steps: [
        {
          id: "draftPrConfigGet",
          kind: "tool",
          tool: "config_get",
          inputs: { keys: [OPEN_DRAFT_PRS_CONFIG_KEY] },
        },
      ],
    },
    {
      id: "draftPrTargets",
      kind: "transform",
      compute: b => draftPrTargets(b),
    },
    {
      // One `gh pr create --draft` per pushed pr-candidate (none when the
      // pass is off). Tolerant: a refused create is reported on its row.
      // Argv only, no shell interpolation of the title or body: `sh -c` gets
      // them as positional parameters and prints the PR url as JSON (the
      // gate's report).
      id: "draftPrs",
      kind: "map",
      over: "$steps.draftPrTargets",
      parallelism: 1,
      onError: "collect",
      steps: [
        {
          id: "draftPrOpen",
          kind: "gate",
          command: "sh",
          cwd: "$steps.gcPlanStatus.repoRoot",
          args: [
            "-c",
            'url=$(gh pr create --draft --base "$1" --head "$2" --title "$3" --body "$4") || exit 1; printf \'{"url":"%s"}\\n\' "$url"',
            "draft-pr",
            "$item.base",
            "$item.head",
            "$item.title",
            "$item.body",
          ],
        },
      ],
    },
    {
      id: "gaps",
      kind: "transform",
      compute: b => computeReviewGaps(b.steps.reviewCandidates, b.steps.branchGcVerify, b.steps.review),
    },
    {
      // Stored verdict records for the report's one-line reasons: the plan
      // entry's verdict summary carries the triage verdict but not its reason.
      id: "verdictLookupTips",
      kind: "transform",
      compute: b => verdictLookupTips(b),
    },
    {
      // Cosmetic, so tolerant: a failed lookup prints "(none recorded)".
      id: "verdictRecords",
      kind: "map",
      over: "$steps.verdictLookupTips",
      parallelism: 4,
      onError: "collect",
      steps: [
        {
          id: "verdictRecordGet",
          kind: "tool",
          tool: "branch_gc_verdict_get",
          inputs: { repoRoot: "$steps.branchGcPlan.plan.repoRoot", sha: "$item.sha" },
        },
      ],
    },
    {
      id: "reviewedWorktreePaths",
      kind: "transform",
      compute: b => reviewedWorktreePaths(b),
    },
    {
      id: "leftoverRequests",
      kind: "transform",
      compute: b => leftoverRequests(b),
    },
    {
      id: "leftoverTargets",
      kind: "transform",
      compute: b => ({
        over: b.steps.leftoverRequests.length > 0 ? [true] : [],
        maxNewPrs: b.input?.maxDraftPrs ?? DEFAULT_MAX_DRAFT_PRS,
      }),
    },
    // After the review (it acts on verdicts recorded this run) and before the
    // applies. Safe to replay on a resumed run: a parked worktree is clean, a
    // published tip has its PR. Tolerant: the rest of the run does not need it.
    tolerantToolStep(
      "leftoverResolve",
      "worktree_gc",
      {
        repoRoot: "$input.repoRoot",
        workspaceSlug: "$input.workspaceSlug",
        apply: true,
        leftovers: "$steps.leftoverRequests",
        maxNewPrs: "$steps.leftoverTargets.maxNewPrs",
        wait: true,
      },
      "$steps.leftoverTargets.over",
    ),
    {
      id: "leftoverResolve",
      kind: "transform",
      // Nothing to settle is not a skipped part.
      compute: b => (b.steps.leftoverRequests.length > 0 ? tolerantOutcome(b.steps.leftoverResolveTry) : { leftovers: [] }),
    },
    {
      id: "worktreeGcApply",
      kind: "tool",
      tool: "worktree_gc",
      inputs: {
        repoRoot: "$input.repoRoot",
        workspaceSlug: "$input.workspaceSlug",
        apply: "$input.applyMerged",
        salvageDirty: false,
        // Apply the plan the review ran against, not a fresh one: worktree_gc
        // re-checks each entry (branch, HEAD, git index, live sessions) and
        // skips with a reason whatever changed while the reviewers worked.
        expectedPlan: "$steps.worktreeGcPlan.plan",
        // Reviewed tier (empty unless applyMerged + applyReviewed): agreed held
        // worktrees, removed worktree-only after worktree_gc's own re-check.
        // Runs before branchGcApply, which then sees the branch unheld.
        reviewedPaths: "$steps.reviewedWorktreePaths",
        // Same as worktreeGcPlan: block for the real outcomes, or an apply
        // would run unreported in the background after the workflow ends.
        wait: true,
      },
      timeout_ms: GC_CALL_TIMEOUT_MS,
    },
    // Skipped when the branch plan failed. branch_gc re-plans on apply and
    // re-classifies every entry right before deleting it, so a plan replayed
    // by a resumed run (resumeOnRestart) never deletes from stale state.
    tolerantToolStep(
      "branchGcApply",
      "branch_gc",
      {
        repoRoot: "$input.repoRoot",
        workspaceSlug: "$input.workspaceSlug",
        apply: "$input.applyMerged",
        includeReviewed: "$input.applyReviewed",
        requireOperatorBelowGuard: "$input.requireOperatorBelowGuard",
        scopes: ["local", "remote", "orphan"],
        // The whole result: it is the run output's `branchGcApply`.
        full: true,
      },
      "$steps.gcPlanStatus.branchTargets",
    ),
    {
      id: "branchGcApply",
      kind: "transform",
      compute: b => tolerantOutcome(b.steps.branchGcApplyTry, "the branch gc plan failed"),
    },
    // Gated exactly like the other apply steps: false ⇒ the tool plans
    // again (a dry run), true ⇒ the engine re-plans and deletes only the
    // refs it re-classifies `safe` immediately before each delete. Skipped
    // when the checkpoint plan failed.
    tolerantToolStep(
      "checkpointGcApply",
      "sandbox_checkpoint_gc",
      {
        repoRoot: "$input.repoRoot",
        workspaceSlug: "$input.workspaceSlug",
        apply: "$input.applyMerged",
        wait: true,
      },
      "$steps.gcPlanStatus.checkpointTargets",
    ),
    {
      id: "checkpointGcApply",
      kind: "transform",
      compute: b => tolerantOutcome(b.steps.checkpointGcApplyTry, "the sandbox checkpoint plan failed"),
    },
    {
      // The operator approval script of the human decision queue, written
      // under ~/.agentproto/branch-gc/<repo>/approve-<date>.sh. Writing it
      // approves nothing: only an operator running it does.
      id: "approvalScript",
      kind: "transform",
      compute: b => writeOperatorApprovalScript(b),
    },
    {
      // Probe + share of empty reviewer turns: decides whether the run is `failed`.
      id: "runHealth",
      kind: "transform",
      compute: b => computeRunHealth(b),
    },
    {
      id: "leftoverQuestions",
      kind: "transform",
      compute: b => (leftoversEnabled(b) ? leftoverQuestions(b) : []),
    },
    {
      // Parts that failed or were skipped, for the report and the run output.
      id: "partFailures",
      kind: "transform",
      compute: b => partFailures(b),
    },
    {
      id: "diskSpace",
      kind: "transform",
      compute: b => diskSpaceStatus(b),
    },
    {
      id: "report",
      kind: "transform",
      compute: b => buildReport(b),
    },
    {
      // Build the provider-agnostic `transmit_message` input from the
      // `notify` input: `{ provider?, alias?, address?, source? }`. `provider`
      // defaults to `telegram` (the daemon's own bot-token path). `channel`
      // is accepted as a legacy alias: `channel: telegram|agentpush` names the
      // provider, while any other channel value is the agentpush destination
      // channel (the old meaning of `channel`) and selects provider
      // `agentpush`. `source` is agentpush's channel; it is never inferred
      // from `address`, and an agentpush send with no channel is skipped with
      // a reason rather than misrouted. Telegram ignores `source`. The engine
      // does not apply `inputs.*.default`, so the fallback lives here.
      // `targets` is a one-element array so the send below can be a tolerant
      // (`onError: "collect"`) map — an unconfigured provider must not fail
      // the run.
      id: "notifyPlan",
      kind: "transform",
      compute: b => {
        const configured = !!b.input?.notify
        const n = b.input?.notify ?? {}
        const address = n.address
        // `channel` is a legacy alias: `telegram`/`agentpush` name the
        // provider, so they are NOT a channel value; anything else is the
        // agentpush destination channel.
        const legacyChannel = n.channel === "telegram" || n.channel === "agentpush" ? undefined : n.channel
        const provider = n.provider || (n.channel ? (legacyChannel ? "agentpush" : n.channel) : "telegram")
        const source = n.source || (provider === "agentpush" ? legacyChannel : address)
        // Only a CONFIGURED notify target can be under-specified; with no
        // `notify` input there is simply nothing to check.
        let skipReason
        if (configured && !address) skipReason = "address required"
        else if (configured && provider === "agentpush" && !source) skipReason = "agentpush source/channel required"
        return {
          // Empty when the target is under-specified: the send is skipped
          // with a clean reason instead of failing transmit_message's schema.
          targets: skipReason ? [] : [true],
          ...(skipReason ? { skipReason } : {}),
          provider,
          alias: n.alias,
          source,
          contactRef: address,
          text: String(b.steps.report ?? "").slice(0, 3500),
        }
      },
    },
    {
      // Notify only when `notify` is set AND there is something to report
      // (a reclaimable ref or a review candidate) — a daily plan-only sweep
      // over an already-clean repo shouldn't page anyone. `kind:"branch"`'s
      // `when` is always ref-string-resolved (never a function, unlike
      // `map.over`/`agent.model` above), so the boolean itself has to be
      // precomputed here rather than expressed inline.
      id: "shouldNotify",
      kind: "transform",
      compute: b => {
        if (!b.input?.notify) return false
        const byClass = b.steps.branchGcPlan?.summary?.byClass ?? {}
        const hasReclaimable = Object.values(byClass).some(c => (c?.reclaim ?? 0) > 0)
        const hasReviewCandidates = (b.steps.reviewCandidates ?? []).length > 0
        // A failed run is always worth an alert (its report says FAILED), and
        // so is a part that failed or was skipped (the report lists it). Low
        // disk space alerts too, even when this sweep removed nothing.
        return (
          hasReclaimable ||
          hasReviewCandidates ||
          b.steps.diskSpace?.low === true ||
          b.steps.runHealth?.failed === true ||
          partFailures(b).length > 0
        )
      },
    },
    {
      id: "maybeNotify",
      kind: "branch",
      branches: [{ when: "$steps.shouldNotify", next: "notify" }],
      default: "skip-notify",
      join: "reportFinal",
    },
    {
      // A notification is best-effort: `onError: "collect"` turns a rejected
      // send (unconfigured provider, missing alias, unapproved template) into
      // a recorded outcome instead of aborting the run. `reportFinal` folds
      // that outcome into the report.
      id: "notify",
      kind: "map",
      over: "$steps.notifyPlan.targets",
      parallelism: 1,
      onError: "collect",
      steps: [
        {
          id: "notifySend",
          kind: "tool",
          tool: "transmit_message",
          inputs: {
            provider: "$steps.notifyPlan.provider",
            alias: "$steps.notifyPlan.alias",
            source: "$steps.notifyPlan.source",
            contact_ref: "$steps.notifyPlan.contactRef",
            text: "$steps.notifyPlan.text",
            bind: false,
          },
        },
      ],
    },
    {
      id: "skip-notify",
      kind: "gate",
      command: "true",
    },
    {
      // Append the delivery outcome so an unconfigured/skipped provider is
      // visible in the run report instead of silently vanishing.
      id: "reportFinal",
      kind: "transform",
      compute: b => {
        const base = String(b.steps.report ?? "")
        // A target notifyPlan already knew it could not deliver (missing
        // address, agentpush with no channel) never reached transmit_message.
        // Gated on `shouldNotify`: a run that never requested a notification
        // (no `notify`, or nothing to report) must not grow a skip line.
        const planned = b.steps.notifyPlan
        if (
          b.steps.shouldNotify === true &&
          planned &&
          typeof planned === "object" &&
          typeof planned.skipReason === "string"
        ) {
          return `${base}\n\nnotify skipped: ${planned.skipReason}`
        }
        const fan = b.steps.notify
        if (!fan || typeof fan !== "object" || (fan.succeeded ?? 0) > 0) return base
        const first = Array.isArray(fan.results) ? fan.results[0] : undefined
        if (!first || first.status !== "rejected") return base
        return `${base}\n\nnotify skipped: ${notifySkipReason(first.error)}`
      },
    },
    {
      // The run ends `failed`, not `done`, when the reviewer could not run:
      // the alert above already went out (its report starts with RUN FAILED).
      id: "maybeFail",
      kind: "branch",
      branches: [{ when: "$steps.runHealth.failed", next: "failRun" }],
      default: "runHealthy",
      join: "runSettled",
    },
    {
      id: "failRun",
      kind: "gate",
      command: "sh",
      args: ["-c", 'printf "%s\\n" "repo-maintenance maintain FAILED: $0" >&2; exit 1', "$steps.runHealth.summary"],
    },
    {
      id: "runHealthy",
      kind: "gate",
      command: "true",
    },
    {
      id: "runSettled",
      kind: "transform",
      compute: b => b.steps.reportFinal,
    },
  ],
  // Always runs — success, failure or cancel: no review worktree outlives the run.
  finally: [
    {
      id: "reviewWorktreesFinally",
      kind: "tool",
      tool: "branch_gc_review_worktree",
      inputs: { repoRoot: "$steps.gcPlanStatus.repoRoot", workspaceSlug: "$input.workspaceSlug", action: "remove", paths: "$steps.reviewWorktreePaths" },
    },
  ],
  result: {
    report: "$steps.reportFinal",
    diskSpace: "$steps.diskSpace",
    gaps: "$steps.gaps",
    runHealth: "$steps.runHealth",
    salvage: "$steps.salvageFollowUp",
    approvalScript: "$steps.approvalScript",
    draftPrs: "$steps.draftPrs",
    leftovers: "$steps.leftoverResolve",
    leftoverQuestions: "$steps.leftoverQuestions",
    review: "$steps.review",
    verdictRecords: "$steps.verdictRecords",
    applyMerged: "$input.applyMerged",
    applyReviewed: "$input.applyReviewed",
    requireOperatorBelowGuard: "$input.requireOperatorBelowGuard",
    branchGcApply: "$steps.branchGcApply",
    worktreeGcApply: "$steps.worktreeGcApply",
    checkpointGcApply: "$steps.checkpointGcApply",
    failures: "$steps.partFailures",
  },
}
