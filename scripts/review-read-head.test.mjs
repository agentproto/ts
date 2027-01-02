// The review must name the commit it read.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { MARKER, setAsideUnread, unreadReviews } from "./review-read-head.mjs"
import { reviewPostedSince } from "../.github/actions/agentproto-run/credential-rotation.mjs"
import { decideReviewReconciliation } from "../.github/agentproto-workflows/lib/reconcile-review-state.mjs"

const READ = "a".repeat(40)
const OTHER = "b".repeat(40)
const since = Date.parse("2027-01-02T10:00:00Z")
const review = (over = {}) => ({
  id: 1,
  state: "APPROVED",
  commit_id: OTHER,
  body: "## Summary\nfine",
  submitted_at: "2027-01-02T10:05:00Z",
  user: { login: "reviewer[bot]" },
  ...over,
})
const pick = reviews => unreadReviews(reviews, { headSha: READ, sinceMs: since, logins: ["reviewer[bot]"] }).map(r => r.id)

test("a review of this run on another commit than the one read is set apart", () => {
  assert.deepEqual(pick([review()]), [1])
  assert.deepEqual(pick([review({ state: "CHANGES_REQUESTED" })]), [1])
  assert.deepEqual(pick([review({ state: "COMMENTED" })]), [1])
})

test("only a review on the commit read is kept, whatever its body says", () => {
  assert.deepEqual(pick([review({ commit_id: READ })]), [])
  assert.deepEqual(pick([review({ body: `sha \`${OTHER}\`` })]), [1])
  assert.deepEqual(pick([review({ body: `sha \`${READ}\`` })]), [1])
  assert.deepEqual(pick([review({ body: MARKER })]), [1])
})

test("a comment already marked is not marked again", () => {
  assert.deepEqual(pick([review({ state: "COMMENTED", body: MARKER })]), [])
})

test("older reviews, other authors and dismissed reviews are left alone", () => {
  assert.deepEqual(pick([review({ submitted_at: "2027-01-02T09:00:00Z" })]), [])
  assert.deepEqual(pick([review({ user: { login: "someone" } })]), [])
  assert.deepEqual(pick([review({ state: "DISMISSED" })]), [])
})

test("each one is marked with the commit read, then dismissed when it carries a verdict", async () => {
  const calls = []
  const result = await setAsideUnread({
    reviews: [review({ id: 1 }), review({ id: 2, state: "COMMENTED" })],
    headSha: READ,
    edit: async (id, body) => calls.push(["edit", id, body]),
    dismiss: async id => calls.push(["dismiss", id]),
  })
  assert.deepEqual(calls.map(c => c.slice(0, 2)), [["edit", 1], ["dismiss", 1], ["edit", 2]])
  assert.ok(calls[0][2].includes(MARKER))
  assert.match(calls[0][2], new RegExp(`sha \`${READ}\``))
  assert.deepEqual(result, { setAside: [1, 2], failed: [] })
})

test("a review that cannot be dismissed is reported", async () => {
  const result = await setAsideUnread({
    reviews: [review()],
    headSha: READ,
    edit: async () => {},
    dismiss: async () => {
      throw new Error("403")
    },
  })
  assert.deepEqual(result, { setAside: [], failed: [1] })
})

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")

test("ci gives the reviewer the commit to read, and checks the reviews afterwards", () => {
  assert.match(ci, /"headSha": "\$\{\{ steps\.headsha\.outputs\.sha \}\}"/)
  const at = ci.indexOf("id: readhead")
  assert.ok(at > ci.indexOf("id: reviewer-agentproto") && at < ci.indexOf("id: postcheck"))
  assert.match(ci.slice(at, at + 900), /node scripts\/review-read-head\.mjs/)
})

test("the fallback check does not count a marked review either", () => {
  const postcheck = ci.slice(ci.indexOf("id: postcheck"), ci.indexOf("id: reviewer\n"))
  assert.ok(postcheck.includes(`endswith("${MARKER}")`))
})

test("the gate neither counts a marked review nor passes when one stayed in place", () => {
  const verify = ci.slice(ci.indexOf("id: verify"), ci.indexOf("id: reconcile"))
  assert.ok(verify.includes(`endswith(\\"${MARKER}\\")`))
  assert.match(verify, /READ_HEAD_FAILED: \$\{\{ needs\.pr-review\.outputs\.readhead__failed \}\}/)
  assert.match(verify, /\[ "\$READ_HEAD_FAILED" = "true" \]/)
})

// A review that was set aside is not a posted review, wherever the job looks for one.
test("every review listing of ci.yml leaves marked reviews out", () => {
  const lines = ci.split("\n")
  const listings = lines.flatMap((line, i) => (/gh api .*\/reviews"/.test(line) ? [lines.slice(i, i + 4).join("\n")] : []))
  assert.equal(listings.length, 5)
  for (const listing of listings) assert.match(listing, /endswith\(\\?"<!-- read-head -->\\?"\) \| not/)
})

test("a review that was set aside does not let the ledger claim a posted review", () => {
  const postcheck = ci.slice(ci.indexOf("id: postcheck"), ci.indexOf("id: reviewer\n"))
  assert.match(postcheck, /SET_ASIDE: \$\{\{ steps\.readhead\.outputs\.set_aside \}\}/)
  assert.match(postcheck, /\[ "\$SET_ASIDE" != "true" \] && node -e/)
})

test("the next lane runs when the only review is set aside, dismissed or on another commit", async () => {
  const since = Date.parse("2027-01-02T10:00:00Z")
  const ask = over =>
    reviewPostedSince({
      repo: "o/r",
      pr: 1,
      token: "t",
      since,
      headSha: READ,
      fetchImpl: async () => ({
        ok: true,
        json: async () => [{ user: { type: "Bot" }, submitted_at: "2027-01-02T10:05:00Z", state: "APPROVED", commit_id: READ, body: "", ...over }],
      }),
    })
  assert.equal(await ask({}), true)
  assert.equal(await ask({ commit_id: OTHER }), false)
  assert.equal(await ask({ state: "DISMISSED" }), false)
  assert.equal(await ask({ state: "COMMENTED", body: MARKER }), false)
})

test("a marked comment is not upgraded to a verdict", () => {
  const decision = decideReviewReconciliation({
    verdict: "approve",
    headSha: READ,
    reviews: [{ commit_id: READ, state: "COMMENTED", body: MARKER, submitted_at: "2027-01-02T10:05:00Z", user: { type: "Bot", login: "r[bot]" } }],
  })
  assert.equal(decision.action, "none")
})

// A review of this very code quotes the mark: only the block the job appends, last, counts.
test("a review that quotes the mark in its text is still a posted review", async () => {
  const quoting = `## Findings\n- only the \`${MARKER}\` mark is left.\n\n## Verdict\nApprove.`
  assert.equal(decideReviewReconciliation({
    verdict: "approve",
    headSha: READ,
    reviews: [{ commit_id: READ, state: "COMMENTED", body: quoting, submitted_at: "2027-01-02T10:05:00Z", user: { type: "Bot", login: "r[bot]" } }],
  }).action, "submit")
  assert.deepEqual(pick([review({ state: "COMMENTED", body: quoting })]), [1])
  const since = Date.parse("2027-01-02T10:00:00Z")
  const posted = await reviewPostedSince({
    repo: "o/r", pr: 1, token: "t", since, headSha: READ,
    fetchImpl: async () => ({ ok: true, json: async () => [{ user: { type: "Bot" }, submitted_at: "2027-01-02T10:05:00Z", state: "APPROVED", commit_id: READ, body: quoting }] }),
  })
  assert.equal(posted, true)
  assert.doesNotMatch(ci, /contains\(\\?"<!-- read-head -->/)
  const written = []
  await setAsideUnread({ reviews: [review()], headSha: READ, edit: async (id, body) => written.push(body), dismiss: async () => {} })
  assert.ok(written[0].endsWith(MARKER))
})

test("no footer is appended after the mark, which would undo it", () => {
  const src = readFileSync(new URL("./stamp-review-footer.mjs", import.meta.url), "utf8")
  assert.match(src, /endsWith\("<!-- read-head -->"\)\) return true/)
})
