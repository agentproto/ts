#!/usr/bin/env node
/**
 * Pure, IO-free decision logic for the provenance backfill sweeper
 * (`scripts/backfill-provenance.mjs`). Kept separate from the network/CLI
 * driver so it is unit-testable without hitting GitHub — mirrors
 * `scripts/lib/artifact-ledger.mjs`.
 *
 * Context: `scripts/stamp-pr-footer.mjs` / `scripts/stamp-review-footer.mjs`
 * stamp the `@agentproto-bot` provenance footer (built by
 * `scripts/lib/provenance-footer.mjs`) onto a PR/review right after the bot
 * creates it. That stamp is deliberately cosmetic (`continue-on-error`,
 * never throws) — a transient GitHub 5xx or a race leaves the artifact
 * permanently unstamped. This sweeper is the self-healing safety net: it
 * scans recently-touched bot artifacts for a missing marker and backfills a
 * footer, best-effort, without the live session data (that's gone by sweep
 * time) — instead correlating the artifact's head sha against the Actions
 * API to recover a run link, when one is still findable.
 */

import { MARKER, buildFooter } from "./provenance-footer.mjs"

export { MARKER }

export const DEFAULT_WINDOW_DAYS = 14
export const DEFAULT_RATE_LIMIT_FLOOR = 100
export const DEFAULT_REVIEW_SCAN_LIMIT = 300

/** GitHub's REST API reports bot-authored objects via `user.type === "Bot"`. */
export function isBotUser(user) {
  return !!user && typeof user === "object" && user.type === "Bot"
}

/** Bot-created delivery PRs live on a `bot/*` head branch (agent-command,
 *  the daemon's `gh_open_pr` lane, catalog-sync's `catalog-sync/auto` is
 *  NOT one of these — deliberately: that branch is a deterministic script,
 *  not an agent session, so it carries no provenance to backfill). */
export function isBotBranch(ref) {
  return typeof ref === "string" && ref.startsWith("bot/")
}

/** Idempotency check shared with the live stampers: a body that already
 *  carries the marker is left untouched. */
export function hasMarker(body, marker = MARKER) {
  return typeof body === "string" && body.includes(marker)
}

/** ISO cutoff timestamp `days` days before `now` (defaults to `new Date()`). */
export function windowCutoffIso(days = DEFAULT_WINDOW_DAYS, now = new Date()) {
  const ms = now.getTime() - days * 24 * 60 * 60 * 1000
  return new Date(ms).toISOString()
}

/** String ISO-timestamp comparison is safe here — both sides are always
 *  `Z`-suffixed GitHub timestamps, so lexicographic order == chronological. */
export function isWithinWindow(timestamp, cutoffIso) {
  return typeof timestamp === "string" && typeof cutoffIso === "string" && timestamp >= cutoffIso
}

/**
 * A PR is an unstamped bot artifact when: authored by a Bot user, delivered
 * on a `bot/*` head branch, touched inside the sweep window, and its body
 * does not already carry the provenance marker.
 */
export function isCandidatePr(pr, cutoffIso) {
  if (!pr || typeof pr !== "object") return false
  if (!isBotUser(pr.user)) return false
  if (!isBotBranch(pr.head?.ref)) return false
  if (!isWithinWindow(pr.updated_at, cutoffIso)) return false
  if (hasMarker(pr.body)) return false
  return true
}

/**
 * A review is an unstamped bot artifact when authored by a Bot user (any
 * PR, not just bot-authored ones — the agentic reviewer posts on every PR),
 * already submitted (not left `PENDING`), whose body does not already carry
 * the marker.
 */
export function isCandidateReview(review) {
  if (!review || typeof review !== "object") return false
  if (!isBotUser(review.user)) return false
  if (review.state === "PENDING") return false
  if (hasMarker(review.body)) return false
  return true
}

/**
 * Pick the workflow run to correlate with a candidate artifact's head sha:
 * the newest COMPLETED run for that exact sha, falling back to the newest
 * run of any status when none has completed yet. Returns `null` when there
 * is no run for that sha at all (the artifact predates Actions retention,
 * or ran on a fork/local session with no matching CI run).
 */
export function selectWorkflowRun(runs, sha) {
  if (!Array.isArray(runs) || !sha) return null
  const matches = runs.filter((r) => r && typeof r === "object" && r.head_sha === sha)
  if (matches.length === 0) return null
  const byRecency = (a, b) => Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0)
  const completed = matches.filter((r) => r.status === "completed").sort(byRecency)
  if (completed.length > 0) return completed[0]
  return [...matches].sort(byRecency)[0]
}

/** True once the remaining rate-limit budget drops at/under `floor` — the
 *  sweep should stop paginating and report rather than risk tripping a 403
 *  partway through a stamp. `remaining` is the raw `x-ratelimit-remaining`
 *  response header value (a string, or already-parsed number). */
export function isRateLimited(remaining, floor = DEFAULT_RATE_LIMIT_FLOOR) {
  if (remaining === null || remaining === undefined || remaining === "") return false
  const n = Number(remaining)
  return Number.isFinite(n) && n <= floor
}

/**
 * Build the backfilled footer for a candidate artifact. Reuses `buildFooter`
 * unchanged (no live session provenance survives to sweep time, so `prov` is
 * omitted) and appends an explicit "backfilled" annotation so the footer is
 * honest about its own provenance — a stamp made after the fact, by the
 * sweeper, not by the original delivery. `correlated` records whether a
 * matching Actions run was found to cite as the run link.
 */
export function buildBackfillFooter({ kind = "review", runId, runUrl, sha, correlated }) {
  const footer = buildFooter({ kind, runId, runUrl, sha })
  const note = correlated
    ? "backfilled by the provenance sweeper (original session details unrecoverable; run correlated by sha)"
    : "backfilled by the provenance sweeper (original session details unrecoverable; no matching workflow run found)"
  return footer.replace(/<\/sub>$/, ` · ${note}</sub>`)
}

/** Render the job-summary markdown table of what the sweep backfilled (or
 *  attempted and failed to). Pure string formatting — no I/O. */
export function renderSummaryTable(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return "_Nothing to backfill — no unstamped bot artifacts found in the sweep window._"
  }
  const header = "| Kind | Item | Run correlated | Result |\n| --- | --- | --- | --- |"
  const lines = rows.map(
    (r) => `| ${r.kind} | ${r.ref} | ${r.correlated ? "yes" : "no"} | ${r.result} |`,
  )
  return [header, ...lines].join("\n")
}
