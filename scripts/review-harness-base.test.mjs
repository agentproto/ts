// The review and fix jobs check out the PR head. What they RUN must come from the
// default branch, and must never leak into what they commit.

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
const TAKE = "git restore --source=FETCH_HEAD --worktree -- .github scripts"
const EXCLUDE = "git add -A -- . ':(exclude).github' ':(exclude)scripts'"

function job(yml, name) {
  const from = yml.indexOf(`\n  ${name}:\n`)
  assert.notEqual(from, -1, name)
  const next = yml.slice(from + 1).search(/\n {2}[a-z-]+:\n/)
  return next === -1 ? yml.slice(from) : yml.slice(from, from + 1 + next)
}

test("pr-review and pr-fix take the harness from the default branch before using it", () => {
  const ci = read(".github/workflows/ci.yml")
  for (const [name, firstUse] of [
    ["pr-review", "node scripts/list-published-changes.mjs"],
    ["pr-fix", "node scripts/review-lanes.mjs"],
  ]) {
    const block = job(ci, name)
    const at = block.indexOf(TAKE)
    assert.notEqual(at, -1, `${name} takes the harness`)
    assert.match(block, /DEFAULT_BRANCH: \$\{\{ github\.event\.repository\.default_branch \}\}/)
    for (const use of [firstUse, "node scripts/review-lanes.mjs", "uses: ./.github/actions/agentproto-run"]) {
      assert.ok(block.indexOf(use) > at, `${name}: ${use} runs after the harness is taken`)
    }
    assert.ok(block.indexOf(EXCLUDE) > at, `${name}: the harness is left out of what it stages`)
    assert.doesNotMatch(block.slice(at), /git add -A\n/, `${name}: no bare "git add -A" after it`)
  }
})

test("the manual review takes it too", () => {
  const manual = read(".github/workflows/agentic-review-manual.yml")
  assert.ok(manual.indexOf(TAKE) !== -1 && manual.indexOf(TAKE) < manual.indexOf("node scripts/review-lanes.mjs"))
})
