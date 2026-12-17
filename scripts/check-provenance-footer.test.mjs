import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { hasProvenanceFooter, waitForProvenanceFooter } from "./check-provenance-footer.mjs"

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

/** Run the step with the body the live `gh pr view` call returns, as the workflow does. */
function runFooterStep(t, body) {
  const dir = mkdtempSync(path.join(tmpdir(), "pr-provenance-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  symlinkSync(path.join(repoRoot, "scripts"), path.join(dir, "scripts"))
  // Mock `gh pr view <number> --repo <repo> --json body --jq ...` so the step reads the
  // "live" body without hitting the network.
  const bin = path.join(dir, "bin")
  mkdirSync(bin)
  writeFileSync(
    path.join(bin, "gh"),
    [
      "#!/usr/bin/env bash",
      'if [ "$1" = "pr" ] && [ "$2" = "view" ]; then',
      "  printf '%s' \"$MOCK_PR_BODY\"",
      "  exit 0",
      "fi",
      'echo "unexpected gh call: $*" >&2',
      "exit 1",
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
      MOCK_PR_BODY: body,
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

test("the footer check re-runs on `edited` and reads the PR body live (not the frozen event payload)", () => {
  const wf = workflow("pr-provenance.yml")
  assert.match(wf, /types: \[opened, edited, reopened, ready_for_review\]/)
  // Body is read live at execution time so a rerun sees a footer stamped after the event.
  assert.match(wf, /gh pr view "\$PR_NUMBER" --repo "\$GH_REPO" --json body --jq '\.body \/\/ ""'/)
  assert.match(wf, /PR_NUMBER: \$\{\{ github\.event\.pull_request\.number \}\}/)
  assert.match(wf, /GH_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(wf, /pull-requests:\s*read/)
  assert.doesNotMatch(wf, /PR_BODY: \$\{\{ github\.event\.pull_request\.body \}\}/)
  assert.match(wf, /PROVENANCE_GRACE_SECONDS: '0'/)
  // The runner-holding poll is gone from ci.yml.
  assert.doesNotMatch(workflow("ci.yml"), /PROVENANCE_GRACE_SECONDS|check-provenance-footer\.mjs/)
})
