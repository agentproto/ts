// The review, gate, fix and merge jobs work on a PR head. What they install,
// build and run comes from the default branch, and none of it is committed.

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
const DEFAULT = "${{ github.event.repository.default_branch }}"
const TO_DEFAULT = "git checkout --quiet --detach FETCH_HEAD"
const TAKE = "git restore --source=FETCH_HEAD --worktree -- .github scripts"

// Anything that executes a file of the checkout.
const RUNS = /\b(node|bash) +(--\S+ +)*\.?\/?(\.github|scripts)\/|import\("\.\/scripts\/|require\('\.\/\.github\/|uses: \.\/\.github\/actions\/agentproto-run/
const BUILDS = /^ +(pnpm|npm|yarn|turbo) (?!config)/m

const configPaths = () => read(".github/workflows/ci.yml").match(/^ {2}REVIEW_CONFIG_PATHS: (.+)$/m)[1].split(" ")

const code = text => text.replace(/^ *#.*$/gm, "")

function job(yml, name) {
  const from = yml.indexOf(`\n  ${name}:\n`)
  assert.notEqual(from, -1, name)
  const next = yml.slice(from + 1).search(/\n {2}[a-z-]+:\n/)
  return code(next === -1 ? yml.slice(from) : yml.slice(from, from + 1 + next))
}

const stepsOf = block => block.split(/\n(?= {6}- )/).slice(1)

/** Every build happens on the default branch's tree, inside one step. */
function assertBuildsOnDefault(steps, name) {
  for (const step of steps.filter(s => BUILDS.test(s))) {
    const from = step.indexOf(TO_DEFAULT)
    const back = step.indexOf('git checkout --quiet --no-overwrite-ignore "$AT"')
    assert.ok(from !== -1 && back > from, `${name}: a build outside the default branch:\n${step}`)
    assert.ok(step.search(BUILDS) > from, `${name}: builds before switching`)
    assert.doesNotMatch(step.slice(back), BUILDS, `${name}: builds after switching back`)
  }
}

for (const name of ["describe", "pr-review", "review-gate", "pr-fix", "auto-merge"]) {
  test(`${name}: nothing of the PR head is built or run as harness`, () => {
    const block = job(read(".github/workflows/ci.yml"), name)
    const steps = stepsOf(block)
    const boot = steps.find(s => s.includes("actions/checkout@v5"))
    assert.ok(boot.includes(`ref: ${DEFAULT}`), `${name}: the first local action comes from the default branch`)
    const taken = steps.findIndex(s => s.includes(TAKE))
    assert.notEqual(taken, -1, `${name}: takes the harness`)
    const early = steps.slice(0, taken).filter(s => RUNS.test(s))
    assert.deepEqual(early, [], `${name}: runs a checkout file before taking the harness`)
    assert.ok(steps.slice(taken).some(s => RUNS.test(s)), `${name}: the check sees what it guards`)
    assertBuildsOnDefault(steps, name)
    for (const add of block.match(/git add -A.*/g) ?? []) {
      for (const path of [".github", "scripts", ...configPaths()]) {
        assert.ok(add.includes(`':(exclude)${path}'`), `${name}: ${path} left out of "${add}"`)
      }
    }
  })
}

for (const name of ["free-review", "claude-cloud-smoke"]) test(`manual ${name}: builds the default branch, then checks the head out`, () => {
  const block = job(read(".github/workflows/agentic-review-manual.yml"), name)
  const steps = stepsOf(block)
  assert.ok(steps.find(s => s.includes("actions/checkout@v5")).includes(`ref: ${DEFAULT}`))
  const head = steps.findIndex(s => s.includes("refs/pull/$PR_NUMBER/head"))
  assert.notEqual(head, -1)
  assert.ok(steps[head].includes(`DEFAULT_BRANCH: ${DEFAULT}`))
  assert.ok(steps[head].includes("PR_NUMBER: ${{ inputs.pr_number }}"))
  const order = [
    'git fetch --quiet origin "refs/pull/$PR_NUMBER/head"',
    "git checkout --quiet --no-overwrite-ignore --detach FETCH_HEAD",
    'git fetch --quiet origin "$DEFAULT_BRANCH"',
    TAKE,
  ].map(line => steps[head].indexOf(line))
  assert.ok(order.every((at, i) => at > (order[i - 1] ?? -1)), `${name}: head, then harness: ${order}`)
  const lanes = steps.findIndex(s => s.includes("node scripts/review-lanes.mjs"))
  if (name === "free-review") assert.ok(lanes > head, "lanes are resolved with the harness in place")
  assert.deepEqual(steps.slice(0, head).filter(s => RUNS.test(s)), [])
  assert.ok(steps.slice(0, head).some(s => BUILDS.test(s)))
  assert.deepEqual(steps.slice(head).filter(s => BUILDS.test(s)), [])
})

test("pr-fix builds only while the fix budget lasts", () => {
  const steps = stepsOf(job(read(".github/workflows/ci.yml"), "pr-fix"))
  const builds = steps.filter(s => BUILDS.test(s))
  assert.equal(builds.length, 1)
  assert.match(builds[0], /steps\.budget\.outputs\.exhausted != 'true'/)
  assert.ok(steps.indexOf(builds[0]) > steps.findIndex(s => s.includes("id: budget")))
})

test("every place that takes the scripts also takes the project config", () => {
  assert.ok(configPaths().includes("AGENTS.md"))
  for (const file of [".github/workflows/ci.yml", ".github/workflows/agentic-review-manual.yml"]) {
    const yml = read(file)
    const count = needle => yml.split(needle).length - 1
    assert.equal(count("for p in $REVIEW_CONFIG_PATHS; do"), count(TAKE), file)
  }
})
