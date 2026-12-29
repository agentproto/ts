/**
 * `local-gh` — the zero-infra sentinel provider (AIP-60 §5 first row).
 *
 * Poll-only: diffs successive {@link PrStatusSnapshot}s (the same
 * `fetchPrStatus` the `review_pr` tool already uses, over the host's
 * authenticated `gh` CLI) into `SentinelEvent`s. No push, no external
 * resource to create/cancel — watching IS polling.
 *
 * State threading through the generic runtime (`sentinel-runtime.ts`) only
 * round-trips `SentinelHandle.cursor` on every `poll()` call (`state` is set
 * once at `create()`/`attach()` and never touched again by the poll path —
 * see that module's `pollSentinel`). So the diffing baseline (the last
 * snapshot), the gh-failure backoff counter, and the last error all live
 * INSIDE the opaque `cursor` string as a small JSON blob — `handle.state`
 * only carries the immutable `{repo, number}` identity set at `create()`.
 * This is a deliberate reading of design §5's "cursor = last snapshot hash
 * in handle.state": since `poll()` cannot persist `state`, the actual
 * snapshot (not just a hash of it) has to travel through `cursor` instead.
 *
 * TWO POLL PATHS. In the daemon, every local-gh GitHub watch is feed-owned
 * (`githubFeedCapabilities.feedKey`), so it is served by the shared
 * `snapshotPoll` (one GraphQL call per repo, plus one `gh run list`): the first
 * snapshot is a silent baseline with NO backfill (a check already failing, a PR
 * already closed, is not reported), a push sends nothing (`synchronize` is
 * filtered out), and the events are marked `replayed`. The per-sentinel
 * `poll()` below is the direct path, used by an embedder with no shared poller
 * and by the runtime when the feed tick throws. It is the one that, on its
 * first poll, emits checks ALREADY failing on an open PR once (a red that
 * predates the watch is still news), and that emits
 * `github.pull_request.synchronize` on a new `headSha`: the check baseline
 * resets to empty, otherwise a same-conclusion rerun on the new head would mint
 * the same check event id as the old head's and be dropped by the delivery
 * dedup. Everything below that says "first poll" or "push" describes `poll()`.
 *
 * REPO SCOPE. A sentinel whose single clause subject is a bare repo
 * (`github:owner/repo`, no `#n`) watches EVERY pull request of that repo, not
 * one: new PRs (`pull_request.opened`), draft -> ready
 * (`pull_request.ready_for_review`), CI verdicts (`check_suite.completed`, one
 * per head once the checks settle or the first failure), reviews, and
 * merge/close (`pull_request.closed`), plus failed workflow runs outside a PR
 * (`workflow_run.completed`: dispatch, push, schedule; one `gh run list` per
 * tick). One GraphQL call per repo per tick, so
 * the cost does not grow with the number of open PRs. It must use
 * `until: never` (a merged PR must not end the watch). The first poll only
 * records what exists - no events for pre-existing PRs.
 *
 * `github.issue_comment.created` (in `GITHUB_DEFAULT_PR_TYPES`) is NOT
 * produced here: it would need its own `issues/:n/comments` poll beyond what
 * `fetchPrStatus` already fetches, and isn't wired up yet. A sentinel
 * watching a PR for comments should add `webhook`/`agentpush` for that type,
 * or wait for this provider to grow it.
 */

import { createHash } from "node:crypto"
import type { GhRunner, PrStatusSnapshot } from "../local-types.js"
import { sentinelPlatform } from "../platform.js"
import { GITHUB_DEFAULT_PR_TYPES } from "../sentinel-github-normalize.js"
import { latestChecks, latestCheckRuns, type CheckRunLike } from "../sentinel-latest-checks.js"
import { githubFeedCapabilities } from "../sentinel-natural-key.js"
import type {
  DeliveryPreference,
  SentinelEvent,
  SentinelHandle,
  SentinelProviderHandle,
  SentinelSpec,
  SnapshotPollHint,
} from "./types.js"

export const LOCAL_GH_SLUG = "local-gh"

const DEFAULT_BACKOFF_BASE_MS = 30_000
const DEFAULT_BACKOFF_CAP_MS = 300_000
/** `local-gh` is the slow fallback for when push (the `webhook` provider) is
 *  not available: one successful poll per sentinel every minute at most,
 *  whatever tick rate the runtime runs at. */
const DEFAULT_MIN_POLL_INTERVAL_MS = 60_000
/** A primary or secondary rate limit does not clear in 30 s: wait it out. */
const RATE_LIMIT_BACKOFF_MS = 900_000

const isRateLimited = (err: unknown): boolean =>
  /HTTP 429|rate limit|secondary rate|abuse detection/i.test(err instanceof Error ? err.message : String(err))

function failureBackoffMs(err: unknown, failures: number, baseMs: number, capMs: number): number {
  const exponential = Math.min(baseMs * 2 ** (failures - 1), capMs)
  return isRateLimited(err) ? Math.max(exponential, RATE_LIMIT_BACKOFF_MS) : exponential
}

// ── Identity (handle.state — set once, never touched by poll()) ─────────

interface LocalGhIdentity {
  repo: string
  /** Absent for a repo-scope watch. */
  number?: number
}

const GITHUB_PR_SUBJECT_RE = /^github:([^/]+\/[^#]+)#(\d+)$/

function parsePrSubject(subject: string): LocalGhIdentity | undefined {
  const m = GITHUB_PR_SUBJECT_RE.exec(subject)
  return m ? { repo: m[1]!, number: Number(m[2]) } : undefined
}

function parseIdentity(state: Record<string, unknown> | undefined): LocalGhIdentity | undefined {
  const repo = state?.repo
  const number = state?.number
  if (typeof repo !== "string") return undefined
  return typeof number === "number" ? { repo, number } : { repo }
}

const GITHUB_REPO_SUBJECT_RE = /^github:([^/#]+\/[^/#]+)$/

function parseRepoSubject(subject: string): string | undefined {
  return GITHUB_REPO_SUBJECT_RE.exec(subject)?.[1]
}

/** The types a repo-scope watch delivers by default: no per-push
 *  `synchronize` and no comments - the brain wants verdicts, not chatter. */
export const GITHUB_REPO_DEFAULT_TYPES: readonly string[] = [
  "github.pull_request.opened",
  "github.pull_request.ready_for_review",
  "github.check_suite.completed",
  "github.workflow_run.completed",
  "github.pull_request_review.submitted",
  "github.pull_request.closed",
]

/** What a local-gh watch receives. Its GitHub watches are feed-owned
 *  (`githubFeedCapabilities.feedKey`), so the daemon polls them through
 *  `snapshotPoll` -> `diffRepo` -> `diffRepoPr` (and `diffRuns`), for a PR
 *  subject and a repo subject alike. That path filters out `synchronize`: a
 *  push sends nothing, and no comment is ever polled. The per-PR `poll()`
 *  (which builds `synchronize`) is not reached there. Kept in step with the
 *  code by `sentinel-watch-types.test.ts`. */
export const LOCAL_GH_EMITTED_TYPES: readonly string[] = [
  "github.pull_request.opened",
  "github.pull_request.ready_for_review",
  "github.check_suite.completed",
  "github.pull_request_review.submitted",
  "github.pull_request.closed",
]

/** A repo watch also gets the failed workflow runs that belong to no PR
 *  (`diffRuns`: push, schedule, dispatch). The event's subject is the repo, so a
 *  PR watch can never match it and keeps `LOCAL_GH_EMITTED_TYPES` alone. */
export const LOCAL_GH_REPO_EMITTED_TYPES: readonly string[] = [
  ...LOCAL_GH_EMITTED_TYPES,
  "github.workflow_run.completed",
]

/** `*` is the only wildcard, like the runtime's type matching. */
function globMatches(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return pattern === value
  const escaped = pattern.split("*").map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")
  return new RegExp(`^${escaped}$`).test(value)
}

const REPO_PRS_CAP = 200

// ── Cursor blob (mutable poll state — see module doc) ────────────────────

interface RepoPrState {
  snapshot: PrStatusSnapshot
  draft: boolean
  closedEmitted: boolean
  /** `<headSha>:<verdict>` of the last CI verdict reported for this PR. */
  ciReported?: string
}

interface LocalGhCursorState {
  /** Repo scope only: every known PR of the repo, by number. Absent until the
   *  first (baseline) poll has run. */
  repoPrs?: Record<string, RepoPrState>
  /** Repo scope: ISO time of the baseline poll; PRs created before it are
   *  history, never "opened" news. */
  baselinedAt?: string
  /** Repo scope: ids of failed non-PR workflow runs already reported (or
   *  present at baseline), newest last, capped. */
  runsReported?: number[]
  snapshot?: PrStatusSnapshot
  consecutiveFailures: number
  /** A terminal `pull_request.closed` event has been emitted for the current
   *  closed episode. Reset when the PR is seen open again. Absent on cursors
   *  written before this field existed, which is what lets the poll heal a
   *  sentinel that baselined an already-closed PR and so never fired. */
  closedEmitted?: boolean
  lastError?: string
  /** ms epoch; `poll()` skips calling `gh` at all until this passes
   *  (design §5: "Backoff on gh errors/rate limit, surfaced via status()"). */
  nextRetryAtMs?: number
}

function parseCursorState(cursor: string | undefined): LocalGhCursorState {
  if (!cursor) return { consecutiveFailures: 0 }
  try {
    const parsed = JSON.parse(cursor) as Partial<LocalGhCursorState>
    return {
      consecutiveFailures: typeof parsed.consecutiveFailures === "number" ? parsed.consecutiveFailures : 0,
      ...(parsed.snapshot ? { snapshot: parsed.snapshot } : {}),
      ...(parsed.repoPrs ? { repoPrs: parsed.repoPrs } : {}),
      ...(parsed.baselinedAt ? { baselinedAt: parsed.baselinedAt } : {}),
      ...(Array.isArray(parsed.runsReported) ? { runsReported: parsed.runsReported } : {}),
      ...(parsed.closedEmitted !== undefined ? { closedEmitted: parsed.closedEmitted } : {}),
      ...(parsed.lastError ? { lastError: parsed.lastError } : {}),
      ...(parsed.nextRetryAtMs !== undefined ? { nextRetryAtMs: parsed.nextRetryAtMs } : {}),
    }
  } catch {
    return { consecutiveFailures: 0 }
  }
}

function serializeCursorState(state: LocalGhCursorState): string {
  return JSON.stringify(state)
}

// ── Diffing (design §5: state change, new reviews, checks newly complete) ──

function subjectsForPr(repo: string, number: number): string[] {
  const owner = repo.split("/")[0] ?? repo
  return [`github:${repo}#${number}`, `github:${repo}`, `github:${owner}`]
}

function mintLocalGhEventId(parts: readonly string[]): string {
  return `evt_${createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 24)}`
}

/** Worst-of rollup for a set of check-run conclusions completing in the same
 *  tick, grouped into one `check_suite.completed` event (design §5: "grouped
 *  per tick"). A `cancelled` run is not a failure: workflow concurrency
 *  cancels superseded runs, so it must not fire a false CI-failure event.
 *  It is not green either — a cancelled required check still blocks merge on
 *  GitHub — so any non-superseded `cancelled` check rolls the verdict up to
 *  `neutral` rather than `success`. */
function rollupConclusion(conclusions: readonly (string | null)[]): string {
  if (conclusions.some(c => c === "failure" || c === "timed_out" || c === "action_required")) {
    return "failure"
  }
  if (conclusions.every(c => c === "success" || c === "skipped" || c === "neutral")) return "success"
  return "neutral"
}

/** Conclusions that make a check count as failing for the CI rollup. */
const FAILING = new Set(["failure", "timed_out", "action_required"])

/** Suite conclusions that make a check suite count as failing: `FAILING`, plus
 *  `startup_failure` — a conclusion only a whole suite carries, for a run
 *  GitHub never got to start, which is exactly the shape of a workflow file it
 *  cannot parse (a failed suite with no job, hence no check run at all). */
const FAILING_SUITE = new Set([...FAILING, "startup_failure"])

/** Comma-join check names for a summary line, capped at 5 then `+N more`. */
function checkNamesForSummary(names: readonly string[]): string {
  const shown = names.slice(0, 5).join(", ")
  return names.length > 5 ? `${shown} +${names.length - 5} more` : shown
}

function makeEvent(input: {
  idParts: readonly string[]
  type: string
  subject: string
  subjects: readonly string[]
  terminal: boolean
  time: string
  data: Record<string, unknown>
  summary: string
}): SentinelEvent {
  return {
    specversion: "1.0",
    id: mintLocalGhEventId(input.idParts),
    source: `//agentproto.local/sentinel/${LOCAL_GH_SLUG}`,
    type: input.type,
    subject: input.subject,
    time: input.time,
    datacontenttype: "application/json",
    data: input.data,
    summary: input.summary,
    subjects: input.subjects,
    terminal: input.terminal,
  }
}

function closedEvent(
  current: PrStatusSnapshot,
  ctx: { repo: string; number: number; subject: string },
  late: boolean,
): SentinelEvent {
  const prTag = `${ctx.repo}#${ctx.number}`
  const merged = current.state === "merged"
  return makeEvent({
    // `fetchedAt` (not just prTag+state) so a reopen-then-close within
    // one watch produces two distinct ids instead of deduping the second.
    idParts: [prTag, "closed", current.state, current.fetchedAt],
    type: "github.pull_request.closed",
    subject: ctx.subject,
    subjects: subjectsForPr(ctx.repo, ctx.number),
    terminal: true,
    time: current.fetchedAt,
    data: {
      action: "closed",
      merged,
      repo: ctx.repo,
      number: ctx.number,
      ...(current.closedAt ? { closed_at: current.closedAt } : {}),
      ...(late ? { late: true } : {}),
    },
    summary: merged ? `PR ${prTag} merged` : `PR ${prTag} closed`,
  })
}

/** `undefined` previous ⇒ this IS the baseline poll — no historical events. */
function diffSnapshots(
  previous: PrStatusSnapshot | undefined,
  current: PrStatusSnapshot,
  ctx: { repo: string; number: number; subject: string },
): SentinelEvent[] {
  // Baseline poll: history (reviews, closes, passes) stays silent, but a check
  // that is ALREADY failing is news the watcher never saw — emit it once
  // (the id is per head + failure set, so a later poll can't repeat it).
  const baseline = !previous
  // A baseline on an already-closed PR has nothing left to fix: stay silent.
  if (baseline && current.state !== "open") return []
  const events: SentinelEvent[] = []
  const subjects = subjectsForPr(ctx.repo, ctx.number)
  const prTag = `${ctx.repo}#${ctx.number}`

  if (previous && previous.state !== current.state && current.state !== "open") {
    events.push(closedEvent(current, ctx, false))
  }

  // GitHub's reviews endpoint returns the full, append-only history — a
  // "new" review is everything past what the previous snapshot already saw.
  const newReviews = previous ? current.reviews.slice(previous.reviews.length) : []
  for (const review of newReviews) {
    events.push(
      makeEvent({
        idParts: [prTag, "review", review.login, review.state, review.submittedAt],
        type: "github.pull_request_review.submitted",
        subject: ctx.subject,
        subjects,
        terminal: false,
        time: current.fetchedAt,
        data: {
          action: "submitted",
          state: review.state.toLowerCase(),
          repo: ctx.repo,
          number: ctx.number,
          actor: review.login,
          ...(review.id !== undefined ? { review_id: review.id } : {}),
        },
        summary: `PR ${prTag} review ${review.state} by ${review.login}`,
      }),
    )
  }

  // A new head sha means every check on `previous` belongs to a commit
  // that's gone — diff checks against an empty baseline so a same-conclusion
  // rerun (e.g. lint fails again) still fires, and surface the push itself
  // as a non-terminal event so a caller watching only for "PR moved" sees it
  // even when no check finishes between polls.
  const headChanged =
    previous !== undefined &&
    previous.headSha !== undefined && current.headSha !== undefined && previous.headSha !== current.headSha
  const checksBaseline = headChanged ? [] : (previous?.checks ?? [])

  if (headChanged) {
    const shortSha = current.headSha!.slice(0, 7)
    events.push(
      makeEvent({
        idParts: [prTag, "synchronize", current.headSha!],
        type: "github.pull_request.synchronize",
        subject: ctx.subject,
        subjects,
        terminal: false,
        time: current.fetchedAt,
        data: {
          action: "synchronize",
          repo: ctx.repo,
          number: ctx.number,
          headSha: current.headSha,
          ...(current.headRefName ? { headRefName: current.headRefName } : {}),
        },
        summary: `New commits pushed to ${prTag} (${shortSha})`,
      }),
    )
  }

  const prevChecks = new Map(checksBaseline.map(c => [c.name, c.conclusion]))
  const nowCompleted = (current.checks ?? []).filter(
    c => c.conclusion !== null && (prevChecks.get(c.name) ?? null) === null,
  )
  // A failure is news the moment it lands, including when a `cancelled`
  // check is rerun on the same head and this time fails (the previous
  // conclusion was not `null`, so `nowCompleted` alone would miss it).
  const prevFailing = new Set(
    checksBaseline.filter(c => FAILING.has(c.conclusion ?? "")).map(c => c.name),
  )
  const all = current.checks ?? []
  const newlyFailed = all.filter(
    c => FAILING.has(c.conclusion ?? "") && !prevFailing.has(c.name),
  )
  // Rollup, not per-check-per-tick: a failure is news the moment it lands
  // (whatever else is still running), and a full pass is news exactly once —
  // when the LAST check of the head settles. Partial passes are silent: a
  // poll that happens to catch one of six checks green is not a verdict.
  const allDone = all.length > 0 && all.every(c => c.conclusion !== null)
  const sha = current.headSha ?? ""
  const sha7 = sha.slice(0, 7)
  if (newlyFailed.length > 0) {
    const names = newlyFailed.map(c => c.name).sort()
    events.push(
      makeEvent({
        // headSha + the failing set: one id per (head, failure set) — a later
        // rollup on the same head mints a DIFFERENT id (the "done" arm below).
        idParts: [prTag, "checks", sha, "failed", names.join(",")],
        type: "github.check_suite.completed",
        subject: ctx.subject,
        subjects,
        terminal: false,
        time: current.fetchedAt,
        data: {
          action: "completed",
          conclusion: "failure",
          repo: ctx.repo,
          number: ctx.number,
          headSha: sha,
          checks: newlyFailed,
          total: all.length,
        },
        summary: `CI failing on ${prTag}${sha7 ? ` (${sha7})` : ""}: ${checkNamesForSummary(names)}`,
      }),
    )
  } else if (!baseline && allDone && nowCompleted.length > 0) {
    const conclusion = rollupConclusion(all.map(c => c.conclusion))
    events.push(
      makeEvent({
        // Stable per head — every tick after the suite settles re-mints the
        // same id, so the delivery dedup keeps the "one verdict per head"
        // guarantee even if a later poll re-reports the same completion set.
        idParts: [prTag, "checks", sha, "done"],
        type: "github.check_suite.completed",
        subject: ctx.subject,
        subjects,
        terminal: false,
        time: current.fetchedAt,
        data: {
          action: "completed",
          conclusion,
          repo: ctx.repo,
          number: ctx.number,
          headSha: sha,
          checks: all,
          total: all.length,
        },
        summary: `CI ${conclusion} on ${prTag}${sha7 ? ` (${sha7})` : ""}: ${all.length} checks`,
      }),
    )
  }

  return events
}


// ── Repo scope (one GraphQL call per repo per tick) ─────────────────────

const REPO_PRS_QUERY = `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(first:30,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title url isDraft state merged closedAt createdAt headRefOid headRefName author{login} reviews(last:50){nodes{databaseId author{login} state submittedAt}} commits(last:1){nodes{commit{checkSuites(first:30){nodes{databaseId status conclusion app{name} workflowRun{workflow{name}}}} statusCheckRollup{contexts(first:60){nodes{__typename ... on CheckRun{name conclusion status databaseId checkSuite{workflowRun{workflow{name}}}} ... on StatusContext{context state}}}}}}}}}}}`

/** One check suite of the head commit. Every suite is kept, settled or not: a
 *  newer run of a workflow supersedes the one before it (`latestSuites`), so an
 *  in-progress rerun must be visible to suppress the failure it is replacing. */
interface HeadSuite {
  app: string
  workflow?: string
  /** GitHub's suite status (`COMPLETED` once it has a conclusion). */
  status: string
  conclusion: string | null
  /** GitHub check suite database id, which orders two runs of one workflow on
   *  the same head, exactly as it does for check runs. */
  id?: number
}

interface RepoPr {
  number: number
  title: string
  url: string
  author: string
  draft: boolean
  createdAt: string
  snapshot: PrStatusSnapshot
  /** Check suites of the head commit, for the CI verdict and natural keys. */
  suites: HeadSuite[]
  /** A workflow run of the head commit has not completed yet. */
  workflowsRunning: boolean
}

interface GqlContext {
  __typename?: string
  name?: string
  conclusion?: string | null
  status?: string
  databaseId?: number | null
  checkSuite?: { workflowRun?: { workflow?: { name?: string } | null } | null } | null
  context?: string
  state?: string
}

interface GqlCheckSuite {
  status?: string
  conclusion?: string | null
  databaseId?: number | null
  app?: { name?: string } | null
  workflowRun?: { workflow?: { name?: string } | null } | null
}

interface GqlPr {
  number: number
  title?: string
  url?: string
  isDraft?: boolean
  state?: string
  merged?: boolean
  closedAt?: string | null
  createdAt?: string
  headRefOid?: string
  headRefName?: string
  author?: { login?: string } | null
  reviews?: { nodes?: Array<{ databaseId?: number | null; author?: { login?: string } | null; state?: string; submittedAt?: string | null } | null> }
  commits?: { nodes?: Array<{ commit?: { checkSuites?: { nodes?: Array<GqlCheckSuite | null> } | null; statusCheckRollup?: { contexts?: { nodes?: Array<GqlContext | null> } } | null } } | null> }
}

function contextToCheck(c: GqlContext): CheckRunLike {
  if (c.__typename === "StatusContext") {
    const state = (c.state ?? "").toUpperCase()
    return {
      name: c.context ?? "",
      conclusion: state === "SUCCESS" ? "success" : state === "FAILURE" || state === "ERROR" ? "failure" : null,
    }
  }
  const done = (c.status ?? "").toUpperCase() === "COMPLETED"
  const workflow = c.checkSuite?.workflowRun?.workflow?.name
  return {
    name: c.name ?? "",
    conclusion: done && c.conclusion ? c.conclusion.toLowerCase() : null,
    ...(typeof c.databaseId === "number" ? { id: c.databaseId } : {}),
    ...(workflow ? { workflow } : {}),
  }
}

async function fetchRepoPrs(gh: GhRunner, repo: string, now: () => Date): Promise<RepoPr[]> {
  const [owner, name] = repo.split("/") as [string, string]
  const out = await gh(["api", "graphql", "-F", `owner=${owner}`, "-F", `name=${name}`, "-f", `query=${REPO_PRS_QUERY}`])
  let parsed: { data?: { repository?: { pullRequests?: { nodes?: Array<GqlPr | null> } } | null } }
  try {
    parsed = JSON.parse(out)
  } catch {
    throw new Error(`gh api graphql for ${repo} returned non-JSON output`)
  }
  const nodes = parsed.data?.repository?.pullRequests?.nodes
  if (!Array.isArray(nodes)) throw new Error(`gh api graphql for ${repo} returned no pull requests`)
  const fetchedAt = now().toISOString()
  return nodes
    .filter((n): n is GqlPr => !!n && typeof n.number === "number")
    .map(n => {
      const contexts = n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []
      const suites = (n.commits?.nodes?.[0]?.commit?.checkSuites?.nodes ?? []).flatMap(x =>
        x?.app?.name
          ? [{
              app: x.app.name,
              ...(x.workflowRun?.workflow?.name ? { workflow: x.workflowRun.workflow.name } : {}),
              status: (x.status ?? "").toUpperCase(),
              conclusion: x.conclusion ? x.conclusion.toLowerCase() : null,
              ...(typeof x.databaseId === "number" ? { id: x.databaseId } : {}),
            }]
          : [],
      )
      // Only suites backed by a workflow run count: an installed app that never
      // reports on the PR leaves its suite `queued` forever.
      const workflowsRunning = (n.commits?.nodes?.[0]?.commit?.checkSuites?.nodes ?? []).some(
        x => !!x?.workflowRun && !!x.status && x.status.toUpperCase() !== "COMPLETED",
      )
      return {
        number: n.number,
        title: n.title ?? "",
        url: n.url ?? "",
        author: n.author?.login ?? "",
        draft: n.isDraft === true,
        createdAt: n.createdAt ?? "",
        suites,
        workflowsRunning,
        snapshot: {
          fetchedAt,
          state: n.state === "MERGED" ? "merged" : n.state === "CLOSED" ? "closed" : "open",
          reviews: (n.reviews?.nodes ?? [])
            .filter(r => !!r && r.state !== "PENDING")
            .map(r => ({
              login: r!.author?.login ?? "",
              state: r!.state ?? "",
              submittedAt: r!.submittedAt ?? "",
              ...(typeof r!.databaseId === "number" ? { id: r!.databaseId } : {}),
            })),
          // Newest run per check: a run cancelled by a newer one on the same
          // head (`cancel-in-progress`) is not a failure.
          checks: latestChecks(contexts.filter((c): c is GqlContext => !!c).map(contextToCheck)),
          ...(n.headRefOid ? { headSha: n.headRefOid } : {}),
          ...(n.headRefName ? { headRefName: n.headRefName } : {}),
          ...(n.closedAt ? { closedAt: n.closedAt } : {}),
        },
      }
    })
}

/** The head's suites as check-like rows, so `latestCheckRuns` can judge them the
 *  way GitHub does: grouped by workflow (by its reporting app when the suite
 *  runs no workflow), only the newest run survives — a rerun that passed
 *  supersedes the failure it replaced, and one still going supersedes it too. */
function suiteRows(suites: readonly HeadSuite[]): CheckRunLike[] {
  return suites.map(s => ({
    name: s.workflow ?? s.app,
    conclusion: s.conclusion,
    ...(s.id !== undefined ? { id: s.id } : {}),
  }))
}

/** Only the newest run of each workflow among the head's suites, settled or
 *  not: a superseded suite is not part of the head's state. */
function latestSuites(suites: readonly HeadSuite[]): HeadSuite[] {
  const rows = suiteRows(suites)
  const kept = new Set(latestCheckRuns(rows))
  return suites.filter((_, i) => kept.has(rows[i]!))
}

/** A suite GitHub has finished, with a conclusion to judge. */
const isSettled = (s: HeadSuite): s is HeadSuite & { conclusion: string } =>
  s.status === "COMPLETED" && s.conclusion !== null

/** The head's settled suites as the event reports them. A superseded `failure`
 *  left in there would mint a natural key that later reads as an
 *  already-reported red. */
function reportedSuites(suites: readonly HeadSuite[]): Array<{ app: string; workflow?: string; conclusion: string }> {
  return latestSuites(suites).flatMap(s =>
    isSettled(s) ? [{ app: s.app, ...(s.workflow ? { workflow: s.workflow } : {}), conclusion: s.conclusion }] : [],
  )
}

/** What is failing on the head: the failed check runs, then the workflow of
 *  every failing suite — the only name a suite that failed without running a
 *  single job has, since it produces no check run. Deduped, sorted. */
function failingNames(checks: PrStatusSnapshot["checks"], suites: readonly HeadSuite[]): string[] {
  const names = new Set((checks ?? []).filter(c => FAILING.has(c.conclusion ?? "")).map(c => c.name))
  for (const s of latestSuites(suites)) {
    if (isSettled(s) && FAILING_SUITE.has(s.conclusion)) names.add(s.workflow ?? s.app)
  }
  return [...names].sort()
}

/** `failure` as soon as one check fails (no need to wait for the rest),
 *  `pending` while any is still running, else the settled rollup.
 *
 *  A workflow registers its jobs as checks progressively, so the listed checks
 *  can all be settled (for example only path-filtered `skipped` ones, seconds
 *  after a push) while a run is still going: that is `pending` too. */
function ciVerdict(
  checks: PrStatusSnapshot["checks"],
  workflowsRunning: boolean,
  suites: readonly HeadSuite[] = [],
): "none" | "pending" | "success" | "failure" | "neutral" {
  // A settled suite can fail with NO job at all: a workflow file GitHub cannot
  // parse dies before registering a single check run, so a rollup over check
  // runs alone reads a false green over it while GitHub's merge box is red.
  // Only the failure side is read from the suites — a suite says a workflow
  // failed, not that the head is mergeable (the runs and check runs say that) —
  // and only the NEWEST run of each counts: a rerun still going, or one that
  // passed, supersedes the failure it replaced.
  if (latestSuites(suites).some(s => isSettled(s) && FAILING_SUITE.has(s.conclusion))) return "failure"
  if (!checks || checks.length === 0) return "none"
  const failing = checks.filter(c => rollupConclusion([c.conclusion]) === "failure")
  if (failing.length > 0) return "failure"
  if (workflowsRunning || checks.some(c => c.conclusion === null)) return "pending"
  return rollupConclusion(checks.map(c => c.conclusion)) === "success" ? "success" : "neutral"
}

function compactPrState(snapshot: PrStatusSnapshot, extra: Omit<RepoPrState, "snapshot">): RepoPrState {
  // A closed, already-reported PR keeps only its state: the cursor is
  // rewritten on every tick, so it must not carry dead PRs' reviews/checks.
  const slim: PrStatusSnapshot =
    snapshot.state !== "open" && extra.closedEmitted
      ? { fetchedAt: snapshot.fetchedAt, state: snapshot.state, reviews: [], checks: [] }
      : snapshot
  return { snapshot: slim, ...extra }
}

function decorate(events: SentinelEvent[], pr: RepoPr): SentinelEvent[] {
  const title = pr.title.length > 80 ? `${pr.title.slice(0, 77)}...` : pr.title
  return events.map(e => ({
    ...e,
    data: {
      ...e.data,
      title: pr.title,
      url: pr.url,
      author: pr.author,
      draft: pr.draft,
      // The branch prefix (`pm-brain/...`, `mainteneur/...`, `fix-pr-<n>-...`)
      // identifies which role/agent opened the PR — `author` cannot, since
      // every PR we open is pushed under the same bot GitHub account.
      ...(pr.snapshot.headRefName ? { headRefName: pr.snapshot.headRefName } : {}),
    },
    summary: title ? `${e.summary} - ${title}` : e.summary,
  }))
}

function diffRepoPr(prev: RepoPrState, pr: RepoPr, repo: string): { events: SentinelEvent[]; next: RepoPrState } {
  const ctx = { repo, number: pr.number, subject: `github:${repo}#${pr.number}` }
  const prTag = `${repo}#${pr.number}`
  const subjects = subjectsForPr(repo, pr.number)
  const now = pr.snapshot
  const events: SentinelEvent[] = []

  // A closed, already-reported PR is stored without its reviews/checks (see
  // compactPrState), so diffing it would replay its whole history as news.
  // Nothing more to say until it is reopened - then it restarts from a fresh
  // baseline.
  if (prev.closedEmitted) {
    return now.state === "open"
      ? { events: [], next: compactPrState(now, { draft: pr.draft, closedEmitted: false }) }
      : { events: [], next: prev }
  }

  if (prev.draft && !pr.draft && now.state === "open") {
    events.push(
      makeEvent({
        idParts: [prTag, "ready", now.fetchedAt],
        type: "github.pull_request.ready_for_review",
        subject: ctx.subject,
        subjects,
        terminal: false,
        time: now.fetchedAt,
        data: { action: "ready_for_review", repo, number: pr.number, ...(now.headSha ? { head_sha: now.headSha } : {}) },
        summary: `PR ${prTag} ready for review`,
      }),
    )
  }

  // Reviews and open->closed come from the per-PR diff; its per-tick check
  // grouping and push events are replaced by the repo-level verdict below.
  const diffed = diffSnapshots(prev.snapshot, now, ctx).filter(
    e => e.type !== "github.check_suite.completed" && e.type !== "github.pull_request.synchronize",
  )
  events.push(...diffed)

  let ciReported = prev.ciReported
  if (now.state === "open") {
    const verdict = ciVerdict(now.checks, pr.workflowsRunning, pr.suites)
    const key = `${now.headSha ?? ""}:${verdict}`
    if ((verdict === "success" || verdict === "failure" || verdict === "neutral") && key !== ciReported) {
      const failed = failingNames(now.checks, pr.suites)
      const suites = reportedSuites(pr.suites)
      events.push(
        makeEvent({
          idParts: [prTag, "ci", now.headSha ?? "", verdict],
          type: "github.check_suite.completed",
          subject: ctx.subject,
          subjects,
          terminal: false,
          time: now.fetchedAt,
          data: {
            action: "completed",
            conclusion: verdict,
            repo,
            number: pr.number,
            ...(now.headSha ? { head_sha: now.headSha } : {}),
            ...(suites.length ? { suites } : {}),
            ...(failed.length ? { failed } : {}),
          },
          summary: `CI ${verdict} for ${prTag}`,
        }),
      )
      ciReported = key
    }
  }

  let closedEmitted: boolean = prev.closedEmitted
  if (now.state === "open") closedEmitted = false
  else if (events.some(e => e.terminal)) closedEmitted = true
  else if (!closedEmitted) {
    events.push(closedEvent(now, ctx, true))
    closedEmitted = true
  }

  return {
    events: decorate(events, pr),
    next: compactPrState(now, { draft: pr.draft, closedEmitted, ...(ciReported ? { ciReported } : {}) }),
  }
}

/** Baseline poll records every PR silently; later polls turn new PRs and
 *  every change of a known PR into events. */
function diffRepo(
  cursor: LocalGhCursorState,
  prs: readonly RepoPr[],
  repo: string,
  fetchedAt: string,
): { events: SentinelEvent[]; repoPrs: Record<string, RepoPrState>; baselinedAt: string } {
  const known = cursor.repoPrs
  const baselinedAt = cursor.baselinedAt ?? fetchedAt
  const next: Record<string, RepoPrState> = { ...(known ?? {}) }
  const events: SentinelEvent[] = []

  for (const pr of [...prs].sort((a, b) => a.number - b.number)) {
    const key = String(pr.number)
    const prev = known?.[key]
    if (!prev) {
      const closed = pr.snapshot.state !== "open"
      const verdict = ciVerdict(pr.snapshot.checks, pr.workflowsRunning, pr.suites)
      const silent = !known || (pr.createdAt !== "" && pr.createdAt < baselinedAt)
      if (!silent) {
        const prTag = `${repo}#${pr.number}`
        const subject = `github:${repo}#${pr.number}`
        const fresh: SentinelEvent[] = [
          makeEvent({
            idParts: [prTag, "opened"],
            type: "github.pull_request.opened",
            subject,
            subjects: subjectsForPr(repo, pr.number),
            terminal: false,
            time: pr.snapshot.fetchedAt,
            data: { action: "opened", repo, number: pr.number },
            summary: `PR ${prTag} opened${pr.author ? ` by ${pr.author}` : ""}${pr.draft ? " (draft)" : ""}`,
          }),
        ]
        if (closed) fresh.push(closedEvent(pr.snapshot, { repo, number: pr.number, subject }, false))
        events.push(...decorate(fresh, pr))
      }
      const settled = verdict === "success" || verdict === "failure" || verdict === "neutral"
      next[key] = compactPrState(pr.snapshot, {
        draft: pr.draft,
        closedEmitted: closed,
        // A baseline-time verdict is history; a new PR's first verdict is news.
        ...(known === undefined && settled ? { ciReported: `${pr.snapshot.headSha ?? ""}:${verdict}` } : {}),
      })
      continue
    }
    const diffed = diffRepoPr(prev, pr, repo)
    events.push(...diffed.events)
    next[key] = diffed.next
  }

  const keys = Object.keys(next)
  if (keys.length > REPO_PRS_CAP) {
    for (const k of keys.sort((a, b) => Number(a) - Number(b)).slice(0, keys.length - REPO_PRS_CAP)) delete next[k]
  }
  return { events, repoPrs: next, baselinedAt }
}

// ── Workflow runs outside a PR (workflow_dispatch, push, schedule) ───────

/** Workflow run `event` values that belong to a pull request. */
const PR_RUN_EVENTS: ReadonlySet<string> = new Set([
  "pull_request",
  "pull_request_target",
  "pull_request_review",
  "pull_request_review_comment",
  "merge_group",
])
const RUN_FAILURES = new Set(["failure", "timed_out", "startup_failure"])
const RUNS_REPORTED_CAP = 200

interface FailedRun {
  id: number
  workflow: string
  event: string
  branch: string
  headSha: string
  url: string
  conclusion: string
  createdAt: string
}

/** Completed, failed workflow runs NOT tied to a pull request. Runs on a PR
 *  are already covered by the PR's own check verdict. */
async function fetchFailedRuns(gh: GhRunner, repo: string): Promise<FailedRun[]> {
  const out = await gh([
    "run", "list", "-R", repo, "--limit", "30",
    "--json", "databaseId,workflowName,conclusion,event,headBranch,headSha,url,createdAt,status",
  ])
  let parsed: unknown
  try {
    parsed = JSON.parse(out)
  } catch {
    throw new Error(`gh run list for ${repo} returned non-JSON output`)
  }
  if (!Array.isArray(parsed)) throw new Error(`gh run list for ${repo} returned no runs`)
  const runs: FailedRun[] = []
  for (const r of parsed as Array<Record<string, unknown>>) {
    const conclusion = typeof r.conclusion === "string" ? r.conclusion.toLowerCase() : ""
    const event = typeof r.event === "string" ? r.event : ""
    if (typeof r.databaseId !== "number" || !RUN_FAILURES.has(conclusion)) continue
    // Runs tied to a PR belong to its own watch, not to the repo's.
    if (PR_RUN_EVENTS.has(event)) continue
    runs.push({
      id: r.databaseId,
      workflow: typeof r.workflowName === "string" ? r.workflowName : "",
      event,
      branch: typeof r.headBranch === "string" ? r.headBranch : "",
      headSha: typeof r.headSha === "string" ? r.headSha : "",
      url: typeof r.url === "string" ? r.url : "",
      conclusion,
      createdAt: typeof r.createdAt === "string" ? r.createdAt : "",
    })
  }
  return runs
}

/** Baseline (`reported` undefined): everything present is history. Later
 *  polls: a failed run not yet reported is news. */
function diffRuns(
  reported: readonly number[] | undefined,
  runs: readonly FailedRun[],
  repo: string,
  fetchedAt: string,
): { events: SentinelEvent[]; reported: number[] } {
  const known = new Set(reported ?? [])
  const events: SentinelEvent[] = []
  const subject = `github:${repo}`
  for (const run of [...runs].sort((a, b) => a.id - b.id)) {
    if (known.has(run.id)) continue
    known.add(run.id)
    if (!reported) continue
    const tag = `${run.workflow || "workflow"} #${run.id}`
    events.push(
      makeEvent({
        idParts: [repo, "run", String(run.id)],
        type: "github.workflow_run.completed",
        subject,
        subjects: [subject],
        terminal: false,
        time: fetchedAt,
        data: {
          action: "completed",
          conclusion: run.conclusion,
          repo,
          runId: run.id,
          workflow: run.workflow,
          event: run.event,
          branch: run.branch,
          headSha: run.headSha,
          url: run.url,
        },
        summary: `${run.workflow || "Workflow"} ${run.conclusion} on ${repo}${run.branch ? `@${run.branch}` : ""} (${run.event || "run"}): ${tag}${run.url ? ` ${run.url}` : ""}`,
      }),
    )
  }
  return { events, reported: [...known].sort((a, b) => a - b).slice(-RUNS_REPORTED_CAP) }
}

// ── Provider ──────────────────────────────────────────────────────────

export interface LocalGhProviderOptions {
  /** Injectable for tests — defaults to the real `gh` binary. */
  gh?: GhRunner
  nowMs?: () => number
  backoffBaseMs?: number
  backoffCapMs?: number
  /** Minimum gap between two successful polls of one sentinel. Default 1 min. */
  minPollIntervalMs?: number
}

export function localGhSentinelProvider(opts?: LocalGhProviderOptions): SentinelProviderHandle {
  const gh = opts?.gh ?? (sentinelPlatform().github.ghRunner?.("sentinel:fallback") ?? sentinelPlatform().github.execGh)
  const nowMs = opts?.nowMs ?? Date.now
  const backoffBaseMs = opts?.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
  const backoffCapMs = opts?.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS
  const minPollIntervalMs = opts?.minPollIntervalMs ?? DEFAULT_MIN_POLL_INTERVAL_MS

  return {
    slug: LOCAL_GH_SLUG,
    name: "Local GitHub CLI",
    version: "0.1.0",
    description:
      "Zero-infra PR watcher over the host's authenticated `gh` CLI — diffs " +
      "successive review_pr-style snapshots, no webhook, no hosted account.",
    requiresSetup: false,
    ...githubFeedCapabilities,
    capabilities: {
      subjects: ["github"],
      push: false,
      poll: true,
      durable: false,
      needsPublicUrl: false,
      // Uses the host's ambient `gh` auth, not a sentinel-managed credential.
      requiresAuth: false,
      typicalLatencyMs: DEFAULT_MIN_POLL_INTERVAL_MS,
    },

    /** A watch needs the run listing when one of its clauses covers the
     *  repository itself and its types, explicit or default, match a workflow
     *  run event. A PR watch (subject `...#n`) never does. */
    snapshotWants(spec: SentinelSpec): SnapshotPollHint {
      const feed = githubFeedCapabilities.feedKey(spec)
      if (!feed) return { workflowRuns: false }
      const wants = spec.match.some(c => {
        // The run event's subject is the repository: a clause covers it when it
        // is that repo, or a prefix of it ending in `*`.
        const covers = c.subject.endsWith("*") ? feed.startsWith(c.subject.slice(0, -1)) : c.subject === feed
        // Same defaults as `defaultTypes`: only a bare repo subject has any.
        const types = c.types && c.types.length > 0 ? c.types : parseRepoSubject(c.subject) ? GITHUB_REPO_DEFAULT_TYPES : []
        return covers && types.some(t => globMatches(t, "github.workflow_run.completed"))
      })
      return { workflowRuns: wants }
    },

    /** One repo-scope GraphQL call as a catch-up: the events since `cursor`'s
     *  baseline, marked `replayed` (AIP-60, feeds). The first call (no cursor)
     *  only records the baseline and returns no event. */
    async snapshotPoll(
      feedKey: string,
      cursor: string | undefined,
      hint?: SnapshotPollHint,
    ): Promise<{ events: SentinelEvent[]; cursor: string }> {
      const repo = /^github:([^/#*\s]+\/[^/#*\s]+)$/.exec(feedKey)?.[1]
      if (!repo) throw new Error(`${LOCAL_GH_SLUG}: "${feedKey}" is not a github:owner/repo feed`)
      const prs = await fetchRepoPrs(gh, repo, () => new Date(nowMs()))
      const state = parseCursorState(cursor)
      const fetchedAt = new Date(nowMs()).toISOString()
      const diffed = diffRepo(state, prs, repo, fetchedAt)
      // Failed workflow runs outside a PR, as the per-sentinel `poll()` reports
      // them, but only when a live watcher can receive them (`hint`): a PR-only
      // feed costs one `gh` call per snapshot, as before. The very first
      // snapshot (no cursor) never lists runs, so a watch's first check is also
      // one call; the next one lists them as the silent baseline, so history is
      // never reported. With no run watcher the reported ids are dropped from the
      // cursor: a repo watch added later starts from a fresh silent baseline,
      // never from old failures. A failing `gh run list` loses no PR event and
      // keeps the ids, so the next snapshot retries.
      let runEvents: SentinelEvent[] = []
      let runsReported = hint?.workflowRuns === false || cursor === undefined ? undefined : state.runsReported
      if (hint?.workflowRuns !== false && cursor !== undefined) {
        try {
          const ran = diffRuns(state.runsReported, await fetchFailedRuns(gh, repo), repo, fetchedAt)
          runEvents = ran.events
          runsReported = ran.reported
        } catch {
          // best-effort
        }
      }
      return {
        events: [...diffed.events, ...runEvents].map(e => ({ ...e, replayed: true })),
        cursor: serializeCursorState({
          repoPrs: diffed.repoPrs,
          baselinedAt: diffed.baselinedAt,
          ...(runsReported ? { runsReported } : {}),
          consecutiveFailures: 0,
        }),
      }
    },

    async check(): Promise<boolean> {
      try {
        // This host only: a stale login on another one must not refuse a watch.
        await gh(["auth", "status", "--hostname", "github.com"])
        return true
      } catch {
        return false
      }
    },

    async create(spec: SentinelSpec, _delivery: DeliveryPreference): Promise<SentinelHandle> {
      if (spec.match.length !== 1) {
        throw new Error(`${LOCAL_GH_SLUG}: exactly one match clause is supported (one sentinel per PR)`)
      }
      const subject = spec.match[0]!.subject
      const repo = parseRepoSubject(subject)
      if (repo) {
        if (spec.until.kind === "subject_terminal") {
          throw new Error(
            `${LOCAL_GH_SLUG}: a repo-wide watch ("${subject}") must use until "never" - the first merged PR would otherwise end it`,
          )
        }
        return { provider: LOCAL_GH_SLUG, remoteId: repo, state: { repo } }
      }
      const identity = parsePrSubject(subject)
      if (!identity || identity.number === undefined) {
        throw new Error(
          `${LOCAL_GH_SLUG}: subject "${subject}" is not a "github:owner/repo#number" PR subject or a "github:owner/repo" repo`,
        )
      }
      return {
        provider: LOCAL_GH_SLUG,
        remoteId: `${identity.repo}#${identity.number}`,
        state: { repo: identity.repo, number: identity.number },
      }
    },

    async attach(handle: SentinelHandle, _delivery: DeliveryPreference): Promise<SentinelHandle> {
      // Nothing external to re-point — the next poll() just resumes from
      // whatever snapshot is already in `handle.cursor`.
      return { ...handle }
    },

    async cancel(_handle: SentinelHandle): Promise<void> {
      // No external resource — local-gh is a pure poll loop.
    },

    async status(handle: SentinelHandle): Promise<{ ok: boolean; detail?: string }> {
      const cursorState = parseCursorState(handle.cursor)
      return cursorState.consecutiveFailures > 0
        ? {
            ok: false,
            detail: cursorState.lastError ?? `gh failing (${cursorState.consecutiveFailures} consecutive failures)`,
          }
        : { ok: true }
    },

    async poll(handle: SentinelHandle, _limit: number): Promise<{ events: SentinelEvent[]; cursor: string }> {
      const identity = parseIdentity(handle.state)
      const cursorState = parseCursorState(handle.cursor)
      if (!identity) {
        return { events: [], cursor: handle.cursor ?? serializeCursorState(cursorState) }
      }
      if (cursorState.nextRetryAtMs !== undefined && nowMs() < cursorState.nextRetryAtMs) {
        return { events: [], cursor: serializeCursorState(cursorState) }
      }

      if (identity.number === undefined) {
        try {
          const prs = await fetchRepoPrs(gh, identity.repo, () => new Date(nowMs()))
          const fetchedAt = new Date(nowMs()).toISOString()
          const diffed = diffRepo(cursorState, prs, identity.repo, fetchedAt)
          // Non-PR failed runs ride the same tick. A failure to list runs
          // must not lose the PR diff: keep the previous run cursor and retry.
          let runEvents: SentinelEvent[] = []
          let runsReported = cursorState.runsReported
          try {
            const ran = diffRuns(cursorState.runsReported, await fetchFailedRuns(gh, identity.repo), identity.repo, fetchedAt)
            runEvents = ran.events
            runsReported = ran.reported
          } catch {
            // best-effort
          }
          return {
            events: [...diffed.events, ...runEvents],
            cursor: serializeCursorState({
              repoPrs: diffed.repoPrs,
              baselinedAt: diffed.baselinedAt,
              ...(runsReported ? { runsReported } : {}),
              consecutiveFailures: 0,
              nextRetryAtMs: nowMs() + minPollIntervalMs,
            }),
          }
        } catch (err) {
          const failures = cursorState.consecutiveFailures + 1
          const backoffMs = failureBackoffMs(err, failures, backoffBaseMs, backoffCapMs)
          return {
            events: [],
            cursor: serializeCursorState({
              ...(cursorState.repoPrs ? { repoPrs: cursorState.repoPrs } : {}),
              ...(cursorState.baselinedAt ? { baselinedAt: cursorState.baselinedAt } : {}),
              ...(cursorState.runsReported ? { runsReported: cursorState.runsReported } : {}),
              consecutiveFailures: failures,
              lastError: err instanceof Error ? err.message : String(err),
              nextRetryAtMs: nowMs() + backoffMs,
            }),
          }
        }
      }

      const subject = `github:${identity.repo}#${identity.number}`
      let snapshot: PrStatusSnapshot
      try {
        snapshot = await sentinelPlatform().github.fetchPrStatus(gh, sentinelPlatform().github.prRef(identity.repo, identity.number), () => new Date(nowMs()))
      } catch (err) {
        const failures = cursorState.consecutiveFailures + 1
        const backoffMs = failureBackoffMs(err, failures, backoffBaseMs, backoffCapMs)
        return {
          events: [],
          cursor: serializeCursorState({
            ...(cursorState.snapshot ? { snapshot: cursorState.snapshot } : {}),
            consecutiveFailures: failures,
            lastError: err instanceof Error ? err.message : String(err),
            nextRetryAtMs: nowMs() + backoffMs,
          }),
        }
      }

      // Same rule as the repo scope: the newest run of each check decides.
      if (snapshot.checks) snapshot = { ...snapshot, checks: latestChecks(snapshot.checks) }
      const ctx = { repo: identity.repo, number: identity.number, subject }
      const events = diffSnapshots(cursorState.snapshot, snapshot, ctx)

      // A PR already merged/closed on the baseline poll (the sentinel was
      // created after it closed, or the PR closed before the first tick) has
      // no open->closed transition to diff, so the terminal event would never
      // fire and `until: subject_terminal` would never expire. Emit it once.
      let closedEmitted = cursorState.closedEmitted ?? false
      if (snapshot.state === "open") closedEmitted = false
      else if (events.some(e => e.terminal)) closedEmitted = true
      else if (!closedEmitted) {
        events.push(closedEvent(snapshot, ctx, true))
        closedEmitted = true
      }

      return {
        events,
        cursor: serializeCursorState({ snapshot, consecutiveFailures: 0, closedEmitted, nextRetryAtMs: nowMs() + minPollIntervalMs }),
      }
    },

    defaultTypes(subject: string): string[] {
      if (parseRepoSubject(subject)) return [...GITHUB_REPO_DEFAULT_TYPES]
      return parsePrSubject(subject) ? [...GITHUB_DEFAULT_PR_TYPES] : []
    },

    emittedTypes(subject: string): readonly string[] | undefined {
      if (parseRepoSubject(subject)) return LOCAL_GH_REPO_EMITTED_TYPES
      return parsePrSubject(subject) ? LOCAL_GH_EMITTED_TYPES : undefined
    },
  }
}
