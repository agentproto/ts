import { test } from "node:test"
import assert from "node:assert/strict"
import {
  MARKER,
  buildBackfillFooter,
  hasMarker,
  isBotBranch,
  isBotUser,
  isCandidatePr,
  isCandidateReview,
  isRateLimited,
  isWithinWindow,
  renderSummaryTable,
  selectWorkflowRun,
  windowCutoffIso,
} from "./backfill-provenance.mjs"

// ── isBotUser / isBotBranch / hasMarker ─────────────────────────────────────

test("isBotUser is true only for a GitHub Bot-typed user", () => {
  assert.equal(isBotUser({ type: "Bot" }), true)
  assert.equal(isBotUser({ type: "User" }), false)
  assert.equal(isBotUser(null), false)
  assert.equal(isBotUser(undefined), false)
})

test("isBotBranch requires the bot/ delivery prefix", () => {
  assert.equal(isBotBranch("bot/fix-123"), true)
  assert.equal(isBotBranch("catalog-sync/auto"), false)
  assert.equal(isBotBranch("main"), false)
  assert.equal(isBotBranch(undefined), false)
})

test("hasMarker detects the deterministic provenance marker", () => {
  assert.equal(hasMarker(`some body\n\n---\n<sub>🤖 **${MARKER}** — PR</sub>`), true)
  assert.equal(hasMarker("plain body, no footer"), false)
  assert.equal(hasMarker(undefined), false)
  assert.equal(hasMarker(123), false)
})

// ── window ───────────────────────────────────────────────────────────────

test("windowCutoffIso subtracts N days from the given now", () => {
  const now = new Date("2026-08-14T00:00:00.000Z")
  assert.equal(windowCutoffIso(14, now), "2026-07-31T00:00:00.000Z")
  assert.equal(windowCutoffIso(1, now), "2026-08-13T00:00:00.000Z")
})

test("isWithinWindow compares ISO timestamps lexicographically", () => {
  const cutoff = "2026-07-31T00:00:00.000Z"
  assert.equal(isWithinWindow("2026-08-01T00:00:00.000Z", cutoff), true)
  assert.equal(isWithinWindow("2026-07-31T00:00:00.000Z", cutoff), true) // inclusive
  assert.equal(isWithinWindow("2026-07-01T00:00:00.000Z", cutoff), false)
  assert.equal(isWithinWindow(undefined, cutoff), false)
})

// ── isCandidatePr ────────────────────────────────────────────────────────

const cutoff = "2026-07-31T00:00:00.000Z"
const basePr = {
  user: { type: "Bot" },
  head: { ref: "bot/fix-123", sha: "deadbeef" },
  updated_at: "2026-08-01T00:00:00.000Z",
  body: "PR body with no footer.",
  number: 42,
}

test("isCandidatePr accepts a bot PR on a bot/ branch, in-window, unstamped", () => {
  assert.equal(isCandidatePr(basePr, cutoff), true)
})

test("isCandidatePr rejects a human-authored PR", () => {
  assert.equal(isCandidatePr({ ...basePr, user: { type: "User" } }, cutoff), false)
})

test("isCandidatePr rejects a non bot/ head branch", () => {
  assert.equal(isCandidatePr({ ...basePr, head: { ref: "main" } }, cutoff), false)
})

test("isCandidatePr rejects a PR outside the sweep window", () => {
  assert.equal(isCandidatePr({ ...basePr, updated_at: "2026-01-01T00:00:00.000Z" }, cutoff), false)
})

test("isCandidatePr rejects a PR whose body already carries the marker (idempotency)", () => {
  const stamped = { ...basePr, body: `${basePr.body}\n\n---\n<sub>🤖 **${MARKER}** — PR</sub>` }
  assert.equal(isCandidatePr(stamped, cutoff), false)
})

test("isCandidatePr is defensive against a malformed record", () => {
  assert.equal(isCandidatePr(null, cutoff), false)
  assert.equal(isCandidatePr({}, cutoff), false)
})

// ── isCandidateReview ────────────────────────────────────────────────────

const baseReview = { user: { type: "Bot" }, state: "COMMENTED", body: "Looks good.", commit_id: "cafef00d" }

test("isCandidateReview accepts a submitted bot review with no marker", () => {
  assert.equal(isCandidateReview(baseReview), true)
})

test("isCandidateReview rejects a human review", () => {
  assert.equal(isCandidateReview({ ...baseReview, user: { type: "User" } }), false)
})

test("isCandidateReview rejects a still-PENDING review", () => {
  assert.equal(isCandidateReview({ ...baseReview, state: "PENDING" }), false)
})

test("isCandidateReview rejects an already-stamped review (idempotency)", () => {
  const stamped = { ...baseReview, body: `${baseReview.body}\n\n---\n<sub>🤖 **${MARKER}** — review</sub>` }
  assert.equal(isCandidateReview(stamped), false)
})

// ── selectWorkflowRun ────────────────────────────────────────────────────

test("selectWorkflowRun prefers the newest COMPLETED run for the sha", () => {
  const runs = [
    { id: 1, head_sha: "abc", status: "completed", created_at: "2026-08-01T00:00:00Z" },
    { id: 2, head_sha: "abc", status: "completed", created_at: "2026-08-02T00:00:00Z" },
    { id: 3, head_sha: "abc", status: "in_progress", created_at: "2026-08-03T00:00:00Z" },
    { id: 4, head_sha: "other", status: "completed", created_at: "2026-08-04T00:00:00Z" },
  ]
  assert.equal(selectWorkflowRun(runs, "abc").id, 2)
})

test("selectWorkflowRun falls back to the newest run of any status when none completed", () => {
  const runs = [
    { id: 1, head_sha: "abc", status: "in_progress", created_at: "2026-08-01T00:00:00Z" },
    { id: 2, head_sha: "abc", status: "queued", created_at: "2026-08-02T00:00:00Z" },
  ]
  assert.equal(selectWorkflowRun(runs, "abc").id, 2)
})

test("selectWorkflowRun returns null when nothing matches the sha", () => {
  assert.equal(selectWorkflowRun([{ id: 1, head_sha: "other" }], "abc"), null)
  assert.equal(selectWorkflowRun([], "abc"), null)
  assert.equal(selectWorkflowRun(null, "abc"), null)
  assert.equal(selectWorkflowRun([{ id: 1, head_sha: "abc" }], undefined), null)
})

// ── isRateLimited ────────────────────────────────────────────────────────

test("isRateLimited trips at/under the floor", () => {
  assert.equal(isRateLimited("100", 100), true)
  assert.equal(isRateLimited("99", 100), true)
  assert.equal(isRateLimited("101", 100), false)
  assert.equal(isRateLimited(50), true) // default floor is 100
})

test("isRateLimited is false for a non-numeric / absent header", () => {
  assert.equal(isRateLimited(null), false)
  assert.equal(isRateLimited(undefined), false)
  assert.equal(isRateLimited("not-a-number"), false)
})

// ── buildBackfillFooter ──────────────────────────────────────────────────

test("buildBackfillFooter with a correlated run cites the run link and says so", () => {
  const footer = buildBackfillFooter({
    kind: "PR",
    runId: "123456",
    runUrl: "https://github.com/agentproto/ts/actions/runs/123456",
    sha: "deadbeef1234567890",
    correlated: true,
  })
  assert.match(footer, /🤖 \*\*@agentproto-bot\*\* — PR/)
  assert.match(footer, /run \[123456\]\(https:\/\/github\.com\/agentproto\/ts\/actions\/runs\/123456\)/)
  assert.match(footer, /sha `deadbee`/)
  assert.match(footer, /backfilled by the provenance sweeper.*run correlated by sha/)
  assert.ok(footer.trimEnd().endsWith("</sub>"))
})

test("buildBackfillFooter without a correlated run omits the run link and says so", () => {
  const footer = buildBackfillFooter({ kind: "review", sha: "cafef00d1234567890", correlated: false })
  assert.doesNotMatch(footer, /run \[/)
  assert.match(footer, /sha `cafef00`/)
  assert.match(footer, /backfilled by the provenance sweeper.*no matching workflow run found/)
})

test("buildBackfillFooter is idempotency-safe input: still carries the MARKER", () => {
  const footer = buildBackfillFooter({ kind: "PR", correlated: false })
  assert.ok(footer.includes(MARKER))
})

// ── renderSummaryTable ───────────────────────────────────────────────────

test("renderSummaryTable reports nothing-to-do plainly", () => {
  assert.match(renderSummaryTable([]), /Nothing to backfill/)
  assert.match(renderSummaryTable(undefined), /Nothing to backfill/)
})

test("renderSummaryTable renders one markdown row per backfilled artifact", () => {
  const table = renderSummaryTable([
    { kind: "PR", ref: "#42", correlated: true, result: "backfilled" },
    { kind: "review", ref: "#42 review 7", correlated: false, result: "failed (500)" },
  ])
  assert.match(table, /\| Kind \| Item \| Run correlated \| Result \|/)
  assert.match(table, /\| PR \| #42 \| yes \| backfilled \|/)
  assert.match(table, /\| review \| #42 review 7 \| no \| failed \(500\) \|/)
})
