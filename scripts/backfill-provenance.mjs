#!/usr/bin/env node
/**
 * Scheduled backfill sweeper for the `@agentproto-bot` provenance footer.
 *
 * `scripts/stamp-pr-footer.mjs` / `scripts/stamp-review-footer.mjs` stamp the
 * footer (`scripts/lib/provenance-footer.mjs`) onto a PR/review right after
 * the bot creates it. That stamp is deliberately cosmetic
 * (`continue-on-error`, and both scripts swallow their own errors) so a
 * transient GitHub 5xx or a race leaves the artifact permanently unstamped —
 * nothing ever retries it. This script is that retry, run on a schedule: it
 * scans recently-touched bot artifacts for a missing marker and backfills a
 * footer.
 *
 * Session-level provenance (session id, adapter, cost, tokens) is gone by
 * sweep time — it lived in the run that created the artifact, which this
 * script has no access to. Best-effort substitute: correlate the artifact's
 * head sha against the Actions API (`GET /actions/runs?head_sha=`) to recover
 * a run id/link; when found, the backfilled footer cites it (with an explicit
 * "backfilled" note); when not, it stamps a minimal footer that says so.
 *
 * Candidates:
 *   - PRs authored by a Bot user, delivered on a `bot/*` head branch,
 *     touched within the sweep window (`DAYS`, default 14), body missing
 *     the marker.
 *   - Reviews authored by a Bot user on ANY PR touched within that window
 *     (the agentic reviewer posts on every PR, not just bot-authored ones),
 *     body missing the marker.
 *
 * Idempotent: candidates are re-resolved live off the GitHub API on every
 * run (never off a local cache), so a PR/review already carrying the marker
 * is never re-stamped — including one this same sweep run just stamped.
 *
 * Defensive: paginates with a hard page cap, stops early (and reports,
 * rather than erroring) when the rate-limit budget runs low, and NEVER
 * exits non-zero over a failed stamp — provenance backfill is cosmetic, a
 * bad run must not turn a green schedule red. Every skip/failure surfaces as
 * a `::warning::` annotation; a job-summary table records what was
 * backfilled.
 *
 * Reads (env):
 *   GITHUB_TOKEN   required — reads + patches PRs/reviews, reads Actions runs
 *   REPO           owner/repo
 *   SERVER_URL     ${{ github.server_url }} (for the run link)
 *   DAYS           sweep window in days (default 14)
 *   REVIEW_SCAN_LIMIT  max PRs scanned for review candidates (default 300)
 */

import { appendFileSync } from "node:fs"
import {
  DEFAULT_RATE_LIMIT_FLOOR,
  DEFAULT_REVIEW_SCAN_LIMIT,
  DEFAULT_WINDOW_DAYS,
  buildBackfillFooter,
  hasMarker,
  isCandidatePr,
  isCandidateReview,
  isRateLimited,
  isWithinWindow,
  renderSummaryTable,
  selectWorkflowRun,
  windowCutoffIso,
} from "./lib/backfill-provenance.mjs"

const MAX_PAGES = 20 // 20 * 100 = 2000 PRs — generous for a 14-day window, bounded regardless

const env = (k) => (process.env[k] ?? "").trim()
const warn = (msg) => console.log(`::warning::backfill-provenance: ${msg}`)
const log = (msg) => console.log(`backfill-provenance: ${msg}`)

// Tracked from the last response's `x-ratelimit-remaining` header — read by
// the review-sweep loop so it can stop early without spending an extra
// request just to check the budget.
let lastRemaining = null

const api = async (method, path, body) => {
  const res = await fetch(`https://api.github.com/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env("GITHUB_TOKEN")}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  const remaining = res.headers.get("x-ratelimit-remaining")
  if (remaining !== null) lastRemaining = remaining
  return { ok: res.ok, status: res.status, json, remaining }
}

/**
 * Page through `repos/{repo}/pulls?state=all&sort=updated&direction=desc`
 * collecting every PR touched within the window. Sorted newest-updated
 * first, so the first page whose LAST item falls outside the window means
 * every later page is entirely outside it too — stop there rather than
 * walking the whole PR history. Returns `{ prs, stoppedForRateLimit }`.
 */
async function collectPrsInWindow(repo, cutoffIso, floor) {
  const prs = []
  let stoppedForRateLimit = false
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { ok, json, remaining, status } = await api(
      "GET",
      `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`,
    )
    if (!ok || !Array.isArray(json)) {
      warn(`listing PRs page ${page} failed (${status}) — stopping the sweep with what was gathered so far.`)
      break
    }
    if (json.length === 0) break
    for (const pr of json) prs.push(pr)
    const last = json[json.length - 1]
    if (!isWithinWindow(last?.updated_at, cutoffIso)) break
    if (isRateLimited(remaining, floor)) {
      warn(`rate-limit budget low (${remaining} remaining) after PR page ${page} — stopping early.`)
      stoppedForRateLimit = true
      break
    }
    if (json.length < 100) break
  }
  return { prs: prs.filter((pr) => isWithinWindow(pr.updated_at, cutoffIso)), stoppedForRateLimit }
}

/** All reviews on one PR, paginated (mirrors stamp-review-footer.mjs). */
async function listReviews(repo, prNumber) {
  const reviews = []
  for (let page = 1; page <= 10; page++) {
    const { ok, json } = await api("GET", `repos/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`)
    if (!ok || !Array.isArray(json) || json.length === 0) break
    reviews.push(...json)
    if (json.length < 100) break
  }
  return reviews
}

/** Best-effort run correlation for a head sha. Never throws; a lookup
 *  failure just means the backfilled footer cites no run. */
async function correlateRun(repo, sha) {
  if (!sha) return null
  const { ok, json } = await api("GET", `repos/${repo}/actions/runs?head_sha=${sha}&per_page=20`)
  if (!ok || !json || !Array.isArray(json.workflow_runs)) return null
  return selectWorkflowRun(json.workflow_runs, sha)
}

async function backfillPr(repo, pr, serverUrl, rows) {
  const sha = pr.head?.sha
  const run = await correlateRun(repo, sha)
  const footer = buildBackfillFooter({
    kind: "PR",
    runId: run ? String(run.id) : undefined,
    runUrl: run ? `${serverUrl}/${repo}/actions/runs/${run.id}` : undefined,
    sha,
    correlated: !!run,
  })
  // Re-fetch immediately before writing: minimises (never eliminates) the
  // window for a second stamp to have landed between listing and here.
  const { ok: fresh, json: freshPr } = await api("GET", `repos/${repo}/pulls/${pr.number}`)
  if (!fresh || !freshPr) {
    warn(`PR #${pr.number}: could not re-fetch before stamping — skipping.`)
    rows.push({ kind: "PR", ref: `#${pr.number}`, correlated: !!run, result: "skip (refetch failed)" })
    return
  }
  if (hasMarker(freshPr.body)) {
    log(`PR #${pr.number} already carries the marker (stamped since listing) — idempotent skip.`)
    return
  }
  const newBody = `${freshPr.body ?? ""}${footer}`
  const { ok, status, json } = await api("PATCH", `repos/${repo}/pulls/${pr.number}`, { body: newBody })
  if (ok) {
    log(`backfilled PR #${pr.number} (${json?.html_url ?? ""}).`)
    rows.push({ kind: "PR", ref: `#${pr.number}`, correlated: !!run, result: "backfilled" })
  } else {
    warn(`PATCH failed (${status}) for PR #${pr.number} — leaving it unstamped.`)
    rows.push({ kind: "PR", ref: `#${pr.number}`, correlated: !!run, result: `failed (${status})` })
  }
}

async function backfillReview(repo, pr, review, serverUrl, rows) {
  const sha = review.commit_id
  const run = await correlateRun(repo, sha)
  const footer = buildBackfillFooter({
    kind: "review",
    runId: run ? String(run.id) : undefined,
    runUrl: run ? `${serverUrl}/${repo}/actions/runs/${run.id}` : undefined,
    sha,
    correlated: !!run,
  })
  const { ok: fresh, json: freshReview } = await api(
    "GET",
    `repos/${repo}/pulls/${pr.number}/reviews/${review.id}`,
  )
  if (!fresh || !freshReview) {
    warn(`review ${review.id} (PR #${pr.number}): could not re-fetch before stamping — skipping.`)
    rows.push({
      kind: "review",
      ref: `#${pr.number} review ${review.id}`,
      correlated: !!run,
      result: "skip (refetch failed)",
    })
    return
  }
  if (hasMarker(freshReview.body)) {
    log(`review ${review.id} already carries the marker (stamped since listing) — idempotent skip.`)
    return
  }
  const { ok, status, json } = await api(
    "PUT",
    `repos/${repo}/pulls/${pr.number}/reviews/${review.id}`,
    { body: `${freshReview.body ?? ""}${footer}` },
  )
  if (ok) {
    log(`backfilled review ${review.id} on PR #${pr.number} (${json?.html_url ?? ""}).`)
    rows.push({ kind: "review", ref: `#${pr.number} review ${review.id}`, correlated: !!run, result: "backfilled" })
  } else {
    warn(`PUT failed (${status}) for review ${review.id} on PR #${pr.number} — leaving it unstamped.`)
    rows.push({
      kind: "review",
      ref: `#${pr.number} review ${review.id}`,
      correlated: !!run,
      result: `failed (${status})`,
    })
  }
}

function writeJobSummary(rows, meta) {
  const summaryPath = env("GITHUB_STEP_SUMMARY")
  const table = renderSummaryTable(rows)
  const body = [
    "### Provenance backfill sweep",
    `Window: last ${meta.days} day(s). Scanned ${meta.prCount} PR(s) in window` +
      (meta.stoppedForRateLimit ? " (stopped early — rate limit)." : "."),
    "",
    table,
    "",
  ].join("\n")
  console.log(body)
  if (summaryPath) {
    try {
      appendFileSync(summaryPath, `${body}\n`)
    } catch (err) {
      warn(`could not write GITHUB_STEP_SUMMARY: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

async function main() {
  const repo = env("REPO")
  if (!env("GITHUB_TOKEN") || !repo) {
    warn("missing GITHUB_TOKEN/REPO — skipping the sweep.")
    return
  }
  const days = Number(env("DAYS")) > 0 ? Number(env("DAYS")) : DEFAULT_WINDOW_DAYS
  const reviewScanLimit =
    Number(env("REVIEW_SCAN_LIMIT")) > 0 ? Number(env("REVIEW_SCAN_LIMIT")) : DEFAULT_REVIEW_SCAN_LIMIT
  const serverUrl = env("SERVER_URL") || "https://github.com"
  const cutoffIso = windowCutoffIso(days)

  const { prs: prsInWindow, stoppedForRateLimit } = await collectPrsInWindow(repo, cutoffIso, DEFAULT_RATE_LIMIT_FLOOR)
  log(`${prsInWindow.length} PR(s) touched in the last ${days} day(s).`)

  const rows = []

  // 1) PR footer backfill.
  const prCandidates = prsInWindow.filter((pr) => isCandidatePr(pr, cutoffIso))
  log(`${prCandidates.length} bot PR(s) missing the provenance marker.`)
  for (const pr of prCandidates) {
    try {
      await backfillPr(repo, pr, serverUrl, rows)
    } catch (err) {
      warn(`PR #${pr.number}: ${err instanceof Error ? err.message : String(err)} — skipping.`)
      rows.push({ kind: "PR", ref: `#${pr.number}`, correlated: false, result: "error" })
    }
  }

  // 2) Review footer backfill — scans reviews on any PR in the window (the
  // reviewer posts on every PR, not just bot-authored ones), capped so a
  // large window can't blow the rate-limit budget on review listing alone.
  const reviewScanPrs = prsInWindow.slice(0, reviewScanLimit)
  if (prsInWindow.length > reviewScanPrs.length) {
    warn(
      `${prsInWindow.length} PRs in window exceeds REVIEW_SCAN_LIMIT=${reviewScanLimit} — ` +
        `only scanning the ${reviewScanPrs.length} most recently updated for missing review footers.`,
    )
  }
  let reviewCandidateCount = 0
  for (const pr of reviewScanPrs) {
    if (isRateLimited(lastRemaining, DEFAULT_RATE_LIMIT_FLOOR)) {
      warn(`rate-limit budget low (${lastRemaining} remaining) — stopping the review sweep early.`)
      break
    }
    let reviews
    try {
      reviews = await listReviews(repo, pr.number)
    } catch (err) {
      warn(`PR #${pr.number}: listing reviews failed (${err instanceof Error ? err.message : String(err)}).`)
      continue
    }
    const candidates = reviews.filter(isCandidateReview)
    reviewCandidateCount += candidates.length
    for (const review of candidates) {
      try {
        await backfillReview(repo, pr, review, serverUrl, rows)
      } catch (err) {
        warn(`review ${review.id} on PR #${pr.number}: ${err instanceof Error ? err.message : String(err)} — skipping.`)
        rows.push({ kind: "review", ref: `#${pr.number} review ${review.id}`, correlated: false, result: "error" })
      }
    }
  }
  log(`${reviewCandidateCount} bot review(s) missing the provenance marker.`)

  writeJobSummary(rows, { days, prCount: prsInWindow.length, stoppedForRateLimit })
}

// Never fail the job over a cosmetic backfill.
main().catch((err) => {
  warn(`${err instanceof Error ? err.message : String(err)} — sweep aborted.`)
})
