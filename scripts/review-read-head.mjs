#!/usr/bin/env node
/**
 * The review must name the commit it read.
 *
 * Runs after the reviewer, outside the model: a review this job's bot submitted
 * that sits on another commit than the one the job handed over is marked with
 * the commit read, then dismissed. The gate does not count a marked review.
 *
 * Env: GITHUB_TOKEN, REPO, PR_NUMBER, HEAD_SHA (the commit read), JOB_START,
 * BOT_SLUG (empty: the workflow token). Writes `failed=true` to GITHUB_OUTPUT
 * when a review could not be checked or set aside.
 */
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const MARKER = "<!-- read-head -->"

// The body is the model's own words: it keeps no review that carries a verdict.
// A comment cannot be dismissed, so its mark is all there is to add.
const marked = review => review.state === "COMMENTED" && String(review.body ?? "").trimEnd().endsWith(MARKER)

export const unreadReviews = (reviews, { headSha, sinceMs, logins }) =>
  reviews.filter(
    review =>
      logins.includes(review.user?.login) &&
      review.state !== "DISMISSED" &&
      review.state !== "PENDING" &&
      Date.parse(review.submitted_at) >= sinceMs &&
      review.commit_id !== headSha &&
      !marked(review),
  )

/** `reviews` are the ones `unreadReviews` returned. A comment cannot be dismissed. */
export const setAsideUnread = async ({ reviews, headSha, edit, dismiss }) => {
  const setAside = []
  const failed = []
  for (const review of reviews) {
    try {
      // The mark goes last: it counts only there, a review may quote it in its text.
      await edit(review.id, `${review.body ?? ""}\n\n<sub>Read at sha \`${headSha}\`, not the commit this review is shown on: not counted.</sub>\n${MARKER}`)
      if (review.state !== "COMMENTED") await dismiss(review.id)
      setAside.push(review.id)
    } catch (err) {
      console.log(`::error::review ${review.id} could not be set aside: ${err.message}`)
      failed.push(review.id)
    }
  }
  return { setAside, failed }
}

async function main() {
  const { GITHUB_TOKEN, REPO, PR_NUMBER, HEAD_SHA, JOB_START, BOT_SLUG } = process.env
  const sinceMs = Date.parse(JOB_START ?? "") - 30_000
  if (!GITHUB_TOKEN || !REPO || !PR_NUMBER || !HEAD_SHA || Number.isNaN(sinceMs)) {
    throw new Error("missing GITHUB_TOKEN, REPO, PR_NUMBER, HEAD_SHA or JOB_START")
  }
  const api = async (method, path, body) => {
    const res = await fetch(`https://api.github.com/repos/${REPO}/pulls/${PR_NUMBER}/reviews${path}`, {
      method,
      headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: "application/vnd.github+json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    if (!res.ok) throw new Error(`${method} reviews${path}: ${res.status}`)
    return res.json()
  }
  const reviews = []
  for (let page = 1; ; page++) {
    const batch = await api("GET", `?per_page=100&page=${page}`)
    reviews.push(...batch)
    if (batch.length < 100) break
  }
  const logins = [BOT_SLUG ? `${BOT_SLUG}[bot]` : "github-actions[bot]"]
  const unread = unreadReviews(reviews, { headSha: HEAD_SHA, sinceMs, logins })
  const { setAside, failed } = await setAsideUnread({
    reviews: unread,
    headSha: HEAD_SHA,
    edit: (id, body) => api("PUT", `/${id}`, { body }),
    dismiss: id => api("PUT", `/${id}/dismissals`, { message: "This review does not name the commit it read.", event: "DISMISS" }),
  })
  console.log(`review-read-head: read ${HEAD_SHA}; set aside ${setAside.join(", ") || "none"}.`)
  if (unread.length > 0) appendFileSync(process.env.GITHUB_OUTPUT, "set_aside=true\n")
  if (failed.length > 0) appendFileSync(process.env.GITHUB_OUTPUT, "failed=true\n")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => {
    console.log(`::error::review-read-head: ${err.message}`)
    process.exit(1)
  })
}
