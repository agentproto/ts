/**
 * Pure GitHub webhook -> CloudEvents `SentinelEvent` normalizer (AIP-60 §4).
 *
 * No I/O, no adapter-kit — a plain function so it can be the SAME normalizer
 * both the (future) `webhook` sentinel provider and agentpush's GitHub
 * source call, byte-identical `type`/`subject`/`data` either way (design
 * §7.3's shared-module requirement). Scope for step 2: the five event types
 * that make up the default PR watch set (design §4's "Default PR type
 * set") — `pull_request`, `pull_request_review`, `check_suite`,
 * `workflow_run`, `issue_comment`. Unrecognized events return `ok: false`
 * rather than throwing — a webhook ingress caller decides what to do with
 * an event it doesn't watch (ack and drop, typically).
 *
 * Field access is defensive (typeof guards, no blind casts) because a
 * webhook payload is untrusted input: a malformed or unexpected shape
 * degrades to `ok: false`, never a thrown exception.
 */

import type { SentinelEvent } from "./sentinel-providers/types.js"

// ── Default PR type set (design §4) ──────────────────────────────────

/** `check_run.*` is deliberately excluded — noise (design §4). */
export const GITHUB_DEFAULT_PR_TYPES: readonly string[] = [
  "github.check_suite.completed",
  "github.workflow_run.completed",
  "github.pull_request_review.submitted",
  "github.pull_request.closed",
  "github.pull_request.synchronize",
  "github.issue_comment.created",
]

/** The actions GitHub documents for each webhook event the normaliser handles
 *  ("Webhook events and payloads", checked 2026-12). The normaliser maps every
 *  action to `github.<event>.<action>` and drops none, and the webhook hook
 *  subscribes to all five events, so each of these can arrive. */
export const GITHUB_DOCUMENTED_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  pull_request: [
    "assigned", "auto_merge_disabled", "auto_merge_enabled", "closed", "converted_to_draft", "demilestoned",
    "dequeued", "edited", "enqueued", "labeled", "locked", "milestoned", "opened", "ready_for_review",
    "reopened", "review_request_removed", "review_requested", "stacked", "synchronize", "unassigned",
    "unlabeled", "unlocked",
  ],
  pull_request_review: ["dismissed", "edited", "submitted"],
  check_suite: ["completed", "requested", "rerequested"],
  workflow_run: ["completed", "in_progress", "requested"],
  issue_comment: ["created", "deleted", "edited", "pinned", "unpinned"],
}

/** Every type `normalizeGithubEvent` can produce, exact: a name outside this
 *  list (`github.pull_request.merged`, `github.check_suite.failed`) is never
 *  sent by a GitHub provider. */
export const GITHUB_EMITTED_TYPES: readonly string[] = Object.entries(GITHUB_DOCUMENTED_ACTIONS).flatMap(
  ([event, actions]) => actions.map(action => `github.${event}.${action}`),
)

// ── Input / output ────────────────────────────────────────────────────

export interface GithubNormalizeInput {
  /** `X-GitHub-Event` header value, e.g. "pull_request". */
  event: string
  /** `X-GitHub-Delivery` header value — GitHub's own stable-across-retries
   *  id, folded into `evt_<deliveryId>` (design §4: "agentpush keeps
   *  GitHub's X-GitHub-Delivery inside its id"). */
  deliveryId: string
  /** Parsed JSON webhook body. */
  payload: unknown
  /** Overrides the CloudEvents `source` URI. Default
   *  `//agentproto.local/sentinel/github`. */
  source?: string
  /** Overrides `time` (ISO-8601). Default `new Date().toISOString()` —
   *  GitHub webhook payloads carry no single canonical delivery timestamp
   *  field across event types, so this is processing time unless the
   *  caller knows better (e.g. replaying a stored delivery). */
  time?: string
}

export type GithubNormalizeResult =
  | { ok: true; event: SentinelEvent }
  | { ok: false; reason: string }

// ── Accessor helpers (untrusted JSON -> typed reads) ─────────────────

function asObject(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}
function str(obj: Record<string, unknown> | undefined, key: string): string | undefined {
  const v = obj?.[key]
  return typeof v === "string" ? v : undefined
}
function num(obj: Record<string, unknown> | undefined, key: string): number | undefined {
  const v = obj?.[key]
  return typeof v === "number" ? v : undefined
}
function bool(obj: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const v = obj?.[key]
  return typeof v === "boolean" ? v : undefined
}
function arr(obj: Record<string, unknown> | undefined, key: string): unknown[] {
  const v = obj?.[key]
  return Array.isArray(v) ? v : []
}

interface RepoParts {
  owner: string
  repo: string
}

function repoParts(payload: Record<string, unknown>): RepoParts | undefined {
  const repository = asObject(payload.repository)
  const fullName = str(repository, "full_name")
  if (fullName) {
    const idx = fullName.indexOf("/")
    if (idx > 0) return { owner: fullName.slice(0, idx), repo: fullName.slice(idx + 1) }
  }
  const ownerLogin = str(asObject(repository?.owner), "login")
  const repoName = str(repository, "name")
  if (ownerLogin && repoName) return { owner: ownerLogin, repo: repoName }
  return undefined
}

function prSubject(owner: string, repo: string, number: number): string {
  return `github:${owner}/${repo}#${number}`
}
function repoSubject(owner: string, repo: string): string {
  return `github:${owner}/${repo}`
}
function ownerSubject(owner: string): string {
  return `github:${owner}`
}
/** Full subject hierarchy, most specific first (design §4). */
function subjectsFor(owner: string, repo: string, number?: number): string[] {
  return number !== undefined
    ? [prSubject(owner, repo, number), repoSubject(owner, repo), ownerSubject(owner)]
    : [repoSubject(owner, repo), ownerSubject(owner)]
}

interface BaseFields {
  deliveryId: string
  source: string
  time: string
}

/** Cap on `review.body` carried in `data.body` — the projection is <= 32 KiB
 *  (SentinelEvent.data) and a review body can be arbitrarily long; ~4 KB of
 *  text is enough for a watching session to see WHY a verdict was given. */
const MAX_REVIEW_BODY_CHARS = 4096
/** One-line snippet appended to `summary` when a review body exists. */
const SUMMARY_SNIPPET_CHARS = 200

function capReviewBody(body: string): string {
  return body.length > MAX_REVIEW_BODY_CHARS ? body.slice(0, MAX_REVIEW_BODY_CHARS) : body
}

/** Whitespace-collapsed prefix of a review body, for the one-line summary. */
function bodySnippet(body: string): string {
  const collapsed = body.replace(/\s+/g, " ").trim()
  return collapsed.length > SUMMARY_SNIPPET_CHARS ? collapsed.slice(0, SUMMARY_SNIPPET_CHARS) : collapsed
}

function actorOf(payload: Record<string, unknown>, ...fallbacks: (Record<string, unknown> | undefined)[]): string {
  for (const obj of fallbacks) {
    const login = str(asObject(obj?.user), "login")
    if (login) return login
  }
  return str(asObject(payload.sender), "login") ?? ""
}

// ── Per-event normalizers ─────────────────────────────────────────────

function normalizePullRequest(payload: Record<string, unknown>, base: BaseFields): GithubNormalizeResult {
  const parts = repoParts(payload)
  if (!parts) return { ok: false, reason: "missing_repository" }
  const action = str(payload, "action")
  if (!action) return { ok: false, reason: "missing_action" }
  const pr = asObject(payload.pull_request)
  const number = num(pr, "number") ?? num(payload, "number")
  if (number === undefined) return { ok: false, reason: "missing_pull_request_number" }
  const merged = bool(pr, "merged") ?? false
  const title = str(pr, "title") ?? ""
  const url = str(pr, "html_url") ?? ""
  const actor = actorOf(payload, pr)
  const headSha = str(asObject(pr?.head), "sha") ?? ""
  const closedAt = str(pr, "closed_at")
  // `synchronize` carries the previous head as `before`: the superseded-head
  // tracker needs it to know which sha a push replaced.
  const before = str(payload, "before")

  const summary =
    action === "closed"
      ? merged
        ? `PR ${parts.owner}/${parts.repo}#${number} merged by ${actor}`
        : `PR ${parts.owner}/${parts.repo}#${number} closed by ${actor}`
      : `PR ${parts.owner}/${parts.repo}#${number} ${action} by ${actor}`

  return {
    ok: true,
    event: {
      specversion: "1.0",
      id: `evt_${base.deliveryId}`,
      source: base.source,
      type: `github.pull_request.${action}`,
      subject: prSubject(parts.owner, parts.repo, number),
      time: base.time,
      datacontenttype: "application/json",
      data: {
        action,
        merged,
        repo: `${parts.owner}/${parts.repo}`,
        number,
        title,
        url,
        actor,
        head_sha: headSha,
        ...(closedAt ? { closed_at: closedAt } : {}),
        ...(before ? { before } : {}),
      },
      summary,
      subjects: subjectsFor(parts.owner, parts.repo, number),
      terminal: action === "closed",
    },
  }
}

function normalizePullRequestReview(payload: Record<string, unknown>, base: BaseFields): GithubNormalizeResult {
  const parts = repoParts(payload)
  if (!parts) return { ok: false, reason: "missing_repository" }
  const action = str(payload, "action")
  if (!action) return { ok: false, reason: "missing_action" }
  const pr = asObject(payload.pull_request)
  const number = num(pr, "number")
  if (number === undefined) return { ok: false, reason: "missing_pull_request_number" }
  const review = asObject(payload.review)
  const state = str(review, "state") ?? "unknown"
  const actor = actorOf(payload, review)
  // Additive (WP-D1): carry the review body + its URL so a watching session
  // learns WHY, not just the verdict. Absent when GitHub sent no body (an
  // empty review keeps the exact pre-existing data/summary shape).
  const body = str(review, "body") ?? ""
  const reviewUrl = str(review, "html_url")
  const reviewId = num(review, "id")
  const snippet = body.trim() ? bodySnippet(body) : ""

  return {
    ok: true,
    event: {
      specversion: "1.0",
      id: `evt_${base.deliveryId}`,
      source: base.source,
      type: `github.pull_request_review.${action}`,
      subject: prSubject(parts.owner, parts.repo, number),
      time: base.time,
      datacontenttype: "application/json",
      data: {
        action,
        state,
        repo: `${parts.owner}/${parts.repo}`,
        number,
        actor,
        ...(reviewId !== undefined ? { review_id: reviewId } : {}),
        ...(body ? { body: capReviewBody(body) } : {}),
        ...(reviewUrl ? { reviewUrl } : {}),
      },
      summary: `PR ${parts.owner}/${parts.repo}#${number} review ${state} by ${actor}${snippet ? ` — ${snippet}` : ""}`,
      subjects: subjectsFor(parts.owner, parts.repo, number),
      terminal: false,
    },
  }
}

/** Shared shape for `check_suite`/`workflow_run` — both key off a nested
 *  object carrying `pull_requests[]` (subject source) and `head_branch`
 *  (repo-level fallback context) (design §7.4: "PR number for
 *  check_suite/workflow_run/status comes from pull_requests[]; when empty,
 *  subject is the repo with data.head_branch"). */
function repoOrPrSubject(
  parts: RepoParts,
  nested: Record<string, unknown> | undefined,
): { subject: string; subjects: string[]; number?: number; headBranch?: string; target: string } {
  const prs = arr(nested, "pull_requests")
  const number = num(asObject(prs[0]), "number")
  const headBranch = str(nested, "head_branch")
  const subject = number !== undefined ? prSubject(parts.owner, parts.repo, number) : repoSubject(parts.owner, parts.repo)
  const subjects = subjectsFor(parts.owner, parts.repo, number)
  const target =
    number !== undefined
      ? `${parts.owner}/${parts.repo}#${number}`
      : `${parts.owner}/${parts.repo}${headBranch ? ` (${headBranch})` : ""}`
  return { subject, subjects, ...(number !== undefined ? { number } : {}), ...(headBranch ? { headBranch } : {}), target }
}

function normalizeCheckSuite(payload: Record<string, unknown>, base: BaseFields): GithubNormalizeResult {
  const parts = repoParts(payload)
  if (!parts) return { ok: false, reason: "missing_repository" }
  const action = str(payload, "action")
  if (!action) return { ok: false, reason: "missing_action" }
  const suite = asObject(payload.check_suite)
  const conclusion = str(suite, "conclusion")
  const located = repoOrPrSubject(parts, suite)
  const appName = str(asObject(suite?.app), "name")
  const headSha = str(suite, "head_sha")

  return {
    ok: true,
    event: {
      specversion: "1.0",
      id: `evt_${base.deliveryId}`,
      source: base.source,
      type: `github.check_suite.${action}`,
      subject: located.subject,
      time: base.time,
      datacontenttype: "application/json",
      data: {
        action,
        conclusion: conclusion ?? null,
        repo: `${parts.owner}/${parts.repo}`,
        ...(located.number !== undefined ? { number: located.number } : {}),
        ...(located.headBranch ? { head_branch: located.headBranch } : {}),
        ...(headSha ? { head_sha: headSha } : {}),
        ...(appName ? { app: appName } : {}),
      },
      // Which suite (app) and which commit (head sha) — a PR can run several
      // suites per push, and "which commit" is what the coalesce key needs.
      summary: `Check suite ${conclusion ?? action}${appName ? ` (${appName})` : ""} for ${located.target}${
        headSha ? ` @ ${headSha.slice(0, 7)}` : ""
      }`,
      subjects: located.subjects,
      terminal: false,
    },
  }
}

function normalizeWorkflowRun(payload: Record<string, unknown>, base: BaseFields): GithubNormalizeResult {
  const parts = repoParts(payload)
  if (!parts) return { ok: false, reason: "missing_repository" }
  const action = str(payload, "action")
  if (!action) return { ok: false, reason: "missing_action" }
  const run = asObject(payload.workflow_run)
  const name = str(run, "name") ?? "workflow"
  const conclusion = str(run, "conclusion")
  const located = repoOrPrSubject(parts, run)
  const headSha = str(run, "head_sha")

  return {
    ok: true,
    event: {
      specversion: "1.0",
      id: `evt_${base.deliveryId}`,
      source: base.source,
      type: `github.workflow_run.${action}`,
      subject: located.subject,
      time: base.time,
      datacontenttype: "application/json",
      data: {
        action,
        name,
        conclusion: conclusion ?? null,
        repo: `${parts.owner}/${parts.repo}`,
        ...(located.number !== undefined ? { number: located.number } : {}),
        ...(located.headBranch ? { head_branch: located.headBranch } : {}),
        ...(headSha ? { head_sha: headSha } : {}),
      },
      summary: `Workflow run "${name}" ${conclusion ?? action} for ${located.target}`,
      subjects: located.subjects,
      terminal: false,
    },
  }
}

function normalizeIssueComment(payload: Record<string, unknown>, base: BaseFields): GithubNormalizeResult {
  const parts = repoParts(payload)
  if (!parts) return { ok: false, reason: "missing_repository" }
  const action = str(payload, "action")
  if (!action) return { ok: false, reason: "missing_action" }
  const issue = asObject(payload.issue)
  const number = num(issue, "number")
  if (number === undefined) return { ok: false, reason: "missing_issue_number" }
  const comment = asObject(payload.comment)
  const actor = actorOf(payload, comment)
  const url = str(comment, "html_url") ?? ""
  const isPullRequest = asObject(issue?.pull_request) !== undefined

  return {
    ok: true,
    event: {
      specversion: "1.0",
      id: `evt_${base.deliveryId}`,
      source: base.source,
      type: `github.issue_comment.${action}`,
      subject: prSubject(parts.owner, parts.repo, number),
      time: base.time,
      datacontenttype: "application/json",
      data: {
        action,
        repo: `${parts.owner}/${parts.repo}`,
        number,
        actor,
        url,
        is_pull_request: isPullRequest,
      },
      summary: `New comment on ${parts.owner}/${parts.repo}#${number} by ${actor}`,
      subjects: subjectsFor(parts.owner, parts.repo, number),
      terminal: false,
    },
  }
}

// ── Dispatcher ────────────────────────────────────────────────────────

export function normalizeGithubEvent(input: GithubNormalizeInput): GithubNormalizeResult {
  const payload = asObject(input.payload)
  if (!payload) return { ok: false, reason: "invalid_payload" }

  const base: BaseFields = {
    deliveryId: input.deliveryId,
    source: input.source ?? "//agentproto.local/sentinel/github",
    time: input.time ?? new Date().toISOString(),
  }

  switch (input.event) {
    case "pull_request":
      return normalizePullRequest(payload, base)
    case "pull_request_review":
      return normalizePullRequestReview(payload, base)
    case "check_suite":
      return normalizeCheckSuite(payload, base)
    case "workflow_run":
      return normalizeWorkflowRun(payload, base)
    case "issue_comment":
      return normalizeIssueComment(payload, base)
    default:
      return { ok: false, reason: `unsupported_event:${input.event}` }
  }
}
