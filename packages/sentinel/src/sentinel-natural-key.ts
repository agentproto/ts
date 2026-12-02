/**
 * GitHub natural keys (AIP-60, feeds: natural key and `replayed`).
 *
 * The push path and the snapshot path report the same fact with different ids
 * (`evt_<delivery id>` vs a hash). The natural key is derived from state that
 * exists on both sides — never from an event timestamp or a transport id — so
 * two reports of one fact collapse to one delivery:
 *
 * | Event                                  | Key                                                |
 * |----------------------------------------|----------------------------------------------------|
 * | `github.pull_request.opened`           | `pr:o/r#N:opened`                                  |
 * | `github.pull_request.ready_for_review` | `pr:o/r#N:ready:<headSha>`                         |
 * | `github.pull_request.closed`           | `pr:o/r#N:closed:<merged|unmerged>:<closedAt>`     |
 * | `github.pull_request.synchronize`      | `pr:o/r#N:head:<sha>`                              |
 * | `github.pull_request_review.submitted` | `pr:o/r#N:review:<reviewId>`                       |
 * | `github.check_suite.completed` and     | `ci:o/r:<sha>:<app>:<workflow or ->:<conclusion>`  |
 * | `github.workflow_run.completed`        |                                                    |
 *
 * `closedAt` is part of the closed key so a close, reopen, close cycle yields
 * two facts. The CI key carries the conclusion so a rerun that flips a verdict
 * is a new fact, and no PR number (a fork's suite has none on the push side).
 * A snapshot CI verdict summarises several suites, so an event may return
 * several keys; it is a duplicate only when every one is already known.
 *
 * A push `check_suite` of GitHub Actions does not say which workflow it ran,
 * so it keeps a `-` workflow segment and has no twin among the snapshot's
 * suites (its `workflow_run` sibling does). The workflow stays in the key on
 * purpose: dropping it would merge two workflows that settle with the same
 * conclusion on one commit and lose one verdict, whereas a missed twin only
 * duplicates.
 *
 * Where a twin cannot be recognised (comments, which the snapshot never
 * produces; a reopened PR, whose push payload has no previous `closed_at`) the
 * result is `undefined` and the event is delivered, deduplicated by id only:
 * at least once, never at most once.
 */

import type { SentinelEvent } from "./sentinel-providers/types.js"

const GITHUB_ACTIONS_APP = "github actions"

function s(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined
}
function n(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined
}

/** One suite as the snapshot or the push reports it. */
export function ciKey(repo: string, sha: string, app: string, workflow: string | undefined, conclusion: string): string {
  return `ci:${repo}:${sha}:${app.trim().toLowerCase()}:${workflow?.trim().toLowerCase() || "-"}:${conclusion.toLowerCase()}`
}

/** The keys of one GitHub event, or `undefined` when it has no natural twin. */
export function githubNaturalKeys(event: SentinelEvent): string[] | undefined {
  const d = event.data as Record<string, unknown>
  const repo = s(d.repo)
  if (!repo) return undefined
  const number = n(d.number)
  const pr = number !== undefined ? `pr:${repo}#${number}` : undefined
  const sha = s(d.head_sha) ?? s(d.headSha)

  switch (event.type) {
    case "github.pull_request.opened":
      return pr ? [`${pr}:opened`] : undefined
    case "github.pull_request.ready_for_review":
      return pr && sha ? [`${pr}:ready:${sha}`] : undefined
    case "github.pull_request.closed": {
      const closedAt = s(d.closed_at)
      return pr && closedAt ? [`${pr}:closed:${d.merged === true ? "merged" : "unmerged"}:${closedAt}`] : undefined
    }
    case "github.pull_request.synchronize":
      return pr && sha ? [`${pr}:head:${sha}`] : undefined
    case "github.pull_request_review.submitted": {
      const id = n(d.review_id)
      return pr && id !== undefined ? [`${pr}:review:${id}`] : undefined
    }
    case "github.check_suite.completed": {
      if (!sha) return undefined
      // Snapshot verdict: one key per suite it summarises.
      if (Array.isArray(d.suites)) {
        const keys = (d.suites as Array<Record<string, unknown>>).flatMap(x => {
          const app = s(x.app)
          const conclusion = s(x.conclusion)
          return app && conclusion ? [ciKey(repo, sha, app, s(x.workflow), conclusion)] : []
        })
        return keys.length > 0 ? keys : undefined
      }
      const app = s(d.app)
      const conclusion = s(d.conclusion)
      return app && conclusion ? [ciKey(repo, sha, app, undefined, conclusion)] : undefined
    }
    case "github.workflow_run.completed": {
      const workflow = s(d.name)
      const conclusion = s(d.conclusion)
      return sha && workflow && conclusion ? [ciKey(repo, sha, GITHUB_ACTIONS_APP, workflow, conclusion)] : undefined
    }
    default:
      return undefined
  }
}

/** `owner/repo` feed key for a GitHub event, from its data. */
export function githubFeedKeyOfEvent(event: SentinelEvent): string | undefined {
  const repo = s((event.data as Record<string, unknown>).repo)
  return repo ? `github:${repo}` : undefined
}

const SPEC_SUBJECT_RE = /^github:([^/#*\s]+\/[^/#*\s]+)(?:#\d+|\*)?$/

/** How long GitHub keeps webhook deliveries; the natural-key window must cover it. */
export const GITHUB_RETENTION_MS = 3 * 24 * 3_600_000

/** The `github:owner/repo` feed a spec belongs to, when all its clauses sit on
 *  one repository (the only shape the GitHub providers accept). */
export function githubFeedKeyOfSpec(spec: { match: ReadonlyArray<{ subject: string }> }): string | undefined {
  const repos = new Set(spec.match.map(c => SPEC_SUBJECT_RE.exec(c.subject)?.[1]))
  if (repos.size !== 1) return undefined
  const [repo] = [...repos]
  return repo ? `github:${repo}` : undefined
}

/** The feed capabilities every GitHub provider shares. */
export const githubFeedCapabilities = {
  feedKey: githubFeedKeyOfSpec,
  naturalKey: githubNaturalKeys,
  retentionMs: GITHUB_RETENTION_MS,
} as const
