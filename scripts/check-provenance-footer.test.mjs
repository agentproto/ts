import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  hasProvenanceFooter,
  isStaleSnapshot,
  waitForCurrentProvenanceFooter,
  waitForProvenanceFooter,
} from "./check-provenance-footer.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.join(here, "..")

const FOOTER = "\n\n---\n<sub>🤖 **@agentproto-bot** — PR · session `sess_1234abcd` · claude-code</sub>"

/** A fake clock: `sleep` advances `now` instead of waiting. */
function fakeClock() {
  let t = 0
  return { now: () => t, sleep: async (ms) => void (t += ms) }
}

test("hasProvenanceFooter matches a rendered footer, not a prose mention", () => {
  assert.equal(hasProvenanceFooter(`body${FOOTER}`), true)
  assert.equal(hasProvenanceFooter("mentions @agentproto-bot in prose"), false)
  assert.equal(hasProvenanceFooter(""), false)
  assert.equal(hasProvenanceFooter(undefined), false)
})

test("a footer already in the initial body passes without polling", async () => {
  let fetches = 0
  const r = await waitForProvenanceFooter({
    initialBody: `body${FOOTER}`,
    fetchBody: () => (fetches++, "x"),
    ...fakeClock(),
  })
  assert.deepEqual(r, { found: true, attempts: 1 })
  assert.equal(fetches, 0)
})

test("a footer stamped after opened passes within the grace period", async () => {
  const bodies = ["body", "body", `body${FOOTER}`]
  const r = await waitForProvenanceFooter({
    initialBody: "body",
    fetchBody: () => bodies.shift(),
    graceMs: 600_000,
    intervalMs: 20_000,
    ...fakeClock(),
  })
  assert.deepEqual(r, { found: true, attempts: 4 })
})

test("a footer that never arrives still fails once the grace period is over", async () => {
  const clock = fakeClock()
  let fetches = 0
  const r = await waitForProvenanceFooter({
    initialBody: "body",
    fetchBody: () => (fetches++, "body"),
    graceMs: 600_000,
    intervalMs: 20_000,
    ...clock,
  })
  assert.equal(r.found, false)
  assert.equal(fetches, 30)
  assert.equal(clock.now(), 600_000)
})

test("a failed fetch is retried, not taken as a verdict", async () => {
  const steps = [() => { throw new Error("502") }, () => `body${FOOTER}`]
  const logs = []
  const r = await waitForProvenanceFooter({
    initialBody: "body",
    fetchBody: () => steps.shift()(),
    log: (m) => logs.push(m),
    ...fakeClock(),
  })
  assert.equal(r.found, true)
  assert.match(logs[0], /502/)
})

test("grace 0 checks the initial body once", async () => {
  let fetches = 0
  const r = await waitForProvenanceFooter({
    initialBody: "body",
    fetchBody: () => (fetches++, `body${FOOTER}`),
    graceMs: 0,
    ...fakeClock(),
  })
  assert.deepEqual(r, { found: false, attempts: 1 })
  assert.equal(fetches, 0)
})

// ── Ignoring a verdict from a superseded PR revision ───────────────────────

const REV1 = "2026-12-29T10:00:01.000Z"
const REV2 = "2026-12-29T10:00:02.000Z"

test("isStaleSnapshot compares the body only, ignoring updatedAt chatter", () => {
  assert.equal(isStaleSnapshot({ body: "a", updatedAt: REV1 }, { body: "a", updatedAt: REV2 }), false)
  assert.equal(isStaleSnapshot({ body: "a", updatedAt: REV1 }, { body: "b", updatedAt: REV1 }), true)
  assert.equal(isStaleSnapshot({ body: "b", updatedAt: REV1 }, { body: "a", updatedAt: REV1 }), true)
  assert.equal(isStaleSnapshot({ body: "a", updatedAt: REV1 }, { body: "a", updatedAt: REV1 }), false)
  assert.equal(isStaleSnapshot({ body: "a\n", updatedAt: REV1 }, { body: "a", updatedAt: REV2 }), false)
  assert.equal(isStaleSnapshot({ body: "a\r\n", updatedAt: REV1 }, { body: "a\n", updatedAt: REV2 }), false)
  assert.equal(isStaleSnapshot({ body: "a", updatedAt: "" }, { body: "a", updatedAt: "" }), false)
})

test("a stable body passes even when updatedAt advances from comments or reviews", async () => {
  const initial = { body: `body${FOOTER}`, updatedAt: REV1 }
  const latest = { body: `body${FOOTER}`, updatedAt: REV2 }
  const r = await waitForCurrentProvenanceFooter({
    initialSnapshot: initial,
    fetchSnapshot: async () => latest,
    graceMs: 0,
    ...fakeClock(),
  })
  assert.deepEqual(r, { found: true, attempts: 2, superseded: 0 })
})

test("a pass computed from an older snapshot is ignored after a newer edit removes the footer", async () => {
  const oldPass = { body: `body${FOOTER}`, updatedAt: REV1 }
  const newerEdit = { body: "body", updatedAt: REV2 }
  const queue = [newerEdit, newerEdit]
  const logs = []
  const r = await waitForCurrentProvenanceFooter({
    initialSnapshot: oldPass,
    fetchSnapshot: async () => queue.shift() ?? newerEdit,
    graceMs: 0,
    ...fakeClock(),
    log: (m) => logs.push(m),
  })
  assert.deepEqual(r, { found: false, attempts: 3, superseded: 1 })
  assert.match(logs.join("\n"), /ignoring that result/)
})

test("a failure computed from an older snapshot is ignored after a newer edit adds the footer", async () => {
  const oldFail = { body: "body", updatedAt: REV1 }
  const newerEdit = { body: `body${FOOTER}`, updatedAt: REV2 }
  const queue = [newerEdit, newerEdit]
  const r = await waitForCurrentProvenanceFooter({
    initialSnapshot: oldFail,
    fetchSnapshot: async () => queue.shift() ?? newerEdit,
    graceMs: 0,
    ...fakeClock(),
  })
  assert.deepEqual(r, { found: true, attempts: 3, superseded: 1 })
})

test("a stable latest snapshot passes and keeps the grace-period polling semantics", async () => {
  const t0 = { body: "body", updatedAt: REV1 }
  const t1 = { body: "body", updatedAt: REV2 }
  const t2 = { body: `body${FOOTER}`, updatedAt: "2026-12-29T10:00:03.000Z" }
  const queue = [t1, t2, t2]
  const r = await waitForCurrentProvenanceFooter({
    initialSnapshot: t0,
    fetchSnapshot: async () => queue.shift() ?? t2,
    graceMs: 40_000,
    intervalMs: 20_000,
    ...fakeClock(),
  })
  assert.deepEqual(r, { found: true, attempts: 4, superseded: 0 })
})

test("verification fetch failures back off and fail closed when exhausted", async () => {
  const clock = fakeClock()
  const logs = []
  let fetches = 0
  const r = await waitForCurrentProvenanceFooter({
    initialSnapshot: { body: `body${FOOTER}`, updatedAt: REV1 },
    fetchSnapshot: async () => {
      fetches++
      throw new Error("502")
    },
    graceMs: 0,
    intervalMs: 5_000,
    maxVerificationAttempts: 3,
    ...clock,
    log: (m) => logs.push(m),
  })
  assert.deepEqual(r, { found: false, attempts: 4, superseded: 0 })
  assert.equal(fetches, 3)
  assert.equal(clock.now(), 10_000)
  assert.match(logs.join("\n"), /failing closed/)
})

test("constant body changes stop after the verification cap instead of spinning", async () => {
  const clock = fakeClock()
  const logs = []
  let n = 0
  const r = await waitForCurrentProvenanceFooter({
    initialSnapshot: { body: "body-0", updatedAt: REV1 },
    fetchSnapshot: async () => ({ body: `body-${++n}`, updatedAt: REV2 }),
    graceMs: 0,
    intervalMs: 1_000,
    maxVerificationAttempts: 3,
    ...clock,
    log: (m) => logs.push(m),
  })
  assert.deepEqual(r, { found: false, attempts: 4, superseded: 3 })
  assert.equal(n, 3)
  assert.equal(clock.now(), 2_000)
  assert.match(logs.join("\n"), /kept changing/)
})

// ── The real pr-provenance.yml step, end to end ───────────────────────────

const workflow = (name) => readFileSync(path.join(repoRoot, ".github", "workflows", name), "utf8")

/** The `run: |` script of pr-provenance.yml's footer step, dedented. */
function footerStepScript() {
  const wf = workflow("pr-provenance.yml")
  const start = wf.indexOf("- name: Check the provenance footer")
  assert.ok(start >= 0, "footer step not found in pr-provenance.yml")
  const lines = wf.slice(start).split("\n")
  const runAt = lines.findIndex((l) => /^\s+run: \|\s*$/.test(l))
  const indent = lines[runAt].match(/^\s*/)[0].length + 2
  const body = []
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim() !== "" && line.match(/^\s*/)[0].length < indent) break
    body.push(line.slice(indent))
  }
  return body.join("\n")
}

/**
 * Run the step with the body/updatedAt the live `gh pr view` calls return, as
 * the workflow does. `live` queues the `{ body, updatedAt }` snapshots returned
 * by the script's atomic `--json body,updatedAt` verification fetches; once
 * exhausted it repeats `{ body, updatedAt }`.
 */
function runFooterStep(t, body, { updatedAt = REV1, live = [] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "pr-provenance-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  symlinkSync(path.join(repoRoot, "scripts"), path.join(dir, "scripts"))
  // Mock `gh pr view <number> --repo <repo> --json ...` so the step reads the
  // "live" PR state without hitting the network.
  const bin = path.join(dir, "bin")
  mkdirSync(bin)
  const queue = path.join(dir, "live-queue.jsonl")
  const calls = path.join(dir, "calls.txt")
  writeFileSync(queue, live.map((s) => JSON.stringify(s)).join("\n") + (live.length ? "\n" : ""))
  writeFileSync(
    path.join(bin, "gh"),
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs")',
      "const args = process.argv.slice(2)",
      'if (args[0] !== "pr" || args[1] !== "view") {',
      '  console.error("unexpected gh call: " + args.join(" "))',
      "  process.exit(1)",
      "}",
      'const jsonAt = args.indexOf("--json")',
      'const fields = jsonAt >= 0 ? args[jsonAt + 1] : ""',
      'if (fields === "body,updatedAt") {',
      "  const countPath = process.env.MOCK_COUNT_FILE",
      '  const n = fs.existsSync(countPath) ? Number(fs.readFileSync(countPath, "utf8") || "0") : 0',
      "  fs.writeFileSync(countPath, String(n + 1))",
      "  let snapshot",
      "  if (n === 0) {",
      "    snapshot = { body: process.env.MOCK_PR_BODY ?? \"\", updatedAt: process.env.MOCK_PR_UPDATED_AT ?? \"\" }",
      "  } else {",
      "    const queuePath = process.env.MOCK_LIVE_QUEUE",
      '    const lines = fs.existsSync(queuePath) ? fs.readFileSync(queuePath, "utf8").split("\\n").filter(Boolean) : []',
      "    if (lines.length) {",
      "      snapshot = JSON.parse(lines[0])",
      '      fs.writeFileSync(queuePath, lines.slice(1).join("\\n") + (lines.length > 1 ? "\\n" : ""))',
      "    } else {",
      "      snapshot = { body: process.env.MOCK_PR_BODY ?? \"\", updatedAt: process.env.MOCK_PR_UPDATED_AT ?? \"\" }",
      "    }",
      "  }",
      "  process.stdout.write(JSON.stringify(snapshot))",
      "} else {",
      '  console.error("unexpected gh view fields: " + fields)',
      "  process.exit(1)",
      "}",
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
  const res = spawnSync("bash", ["-e", "-c", footerStepScript()], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      PR_NUMBER: "123",
      GH_REPO: "agentproto/ts",
      GH_TOKEN: "test-token",
      PROVENANCE_GRACE_SECONDS: "0",
      PROVENANCE_POLL_SECONDS: "0",
      MOCK_PR_BODY: body,
      MOCK_PR_UPDATED_AT: updatedAt,
      MOCK_LIVE_QUEUE: queue,
      MOCK_COUNT_FILE: calls,
    },
  })
  return { status: res.status, output: `${res.stdout}${res.stderr}` }
}

test("pr-provenance.yml passes a stamped body", (t) => {
  const r = runFooterStep(t, "PR body" + FOOTER)
  assert.equal(r.status, 0, r.output)
})

test("pr-provenance.yml fails a footer-less body, once, without polling", (t) => {
  const r = runFooterStep(t, "PR body")
  assert.equal(r.status, 1, r.output)
  assert.match(r.output, /carries no agentproto provenance footer/)
})

test("pr-provenance.yml ignores a stale pass after a newer edit removes the footer", (t) => {
  const newer = { body: "PR body", updatedAt: REV2 }
  const r = runFooterStep(t, "PR body" + FOOTER, { updatedAt: REV1, live: [newer, newer] })
  assert.equal(r.status, 1, r.output)
  assert.match(r.output, /ignoring that result/)
})

test("pr-provenance.yml ignores a stale failure after a newer edit adds the footer", (t) => {
  const newer = { body: "PR body" + FOOTER, updatedAt: REV2 }
  const r = runFooterStep(t, "PR body", { updatedAt: REV1, live: [newer, newer] })
  assert.equal(r.status, 0, r.output)
  assert.match(r.output, /ignoring that result/)
})

test("the footer check re-runs on `edited` and reads the PR body live (not the frozen event payload)", () => {
  const wf = workflow("pr-provenance.yml")
  assert.match(wf, /types: \[opened, edited, reopened, ready_for_review\]/)
  // Per-PR concurrency cancels an in-flight older event when a newer edit arrives.
  assert.match(wf, /group: pr-provenance-\$\{\{ github\.event\.pull_request\.number \}\}/)
  assert.match(wf, /cancel-in-progress:\s*true/)
  // One atomic live body+updatedAt snapshot at execution time so a rerun sees a
  // footer stamped after the event, and the check ignores superseded bodies.
  assert.match(
    wf,
    /PR_SNAPSHOT_JSON="\$\(gh pr view "\$PR_NUMBER" --repo "\$GH_REPO" --json body,updatedAt\)"/,
  )
  assert.match(wf, /export PR_SNAPSHOT_JSON/)
  assert.match(wf, /PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}/)
  assert.match(wf, /GH_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(wf, /pull-requests:\s*read/)
  assert.doesNotMatch(wf, /PR_BODY: \$\{\{ github\.event\.pull_request\.body \}\}/)
  assert.doesNotMatch(wf, /PR_SNAPSHOT_JSON: \$\{\{ github\.event\.pull_request\./)
  assert.doesNotMatch(wf, /gh pr view[^\n]*--json body --jq/)
  assert.match(wf, /PROVENANCE_GRACE_SECONDS: '0'/)
  // The runner-holding poll is gone from ci.yml.
  assert.doesNotMatch(workflow("ci.yml"), /PROVENANCE_GRACE_SECONDS|check-provenance-footer\.mjs/)
})
