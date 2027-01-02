// The review must name the commit it read.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { MARKER, setAsideUnread, unreadReviews } from "./review-read-head.mjs"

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

test("a review on the commit read, or naming the commit it is on, is kept", () => {
  assert.deepEqual(pick([review({ commit_id: READ })]), [])
  assert.deepEqual(pick([review({ body: `sha \`${OTHER.slice(0, 7)}\`` })]), [])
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

test("the gate neither counts a marked review nor passes when one stayed in place", () => {
  const verify = ci.slice(ci.indexOf("id: verify"), ci.indexOf("id: reconcile"))
  assert.ok(verify.includes(`contains(\\"${MARKER}\\")`))
  assert.match(verify, /READ_HEAD_FAILED: \$\{\{ needs\.pr-review\.outputs\.readhead__failed \}\}/)
  assert.match(verify, /\[ "\$READ_HEAD_FAILED" = "true" \]/)
})
