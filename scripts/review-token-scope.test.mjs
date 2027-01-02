// The automatic review's App token only reads code and writes to pull requests,
// and is not left where a `git push` would pick it up.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"

const here = path => new URL(`../.github/${path}`, import.meta.url)
const read = path => readFileSync(here(path), "utf8")

test("the review job asks for the narrowed token", () => {
  const job = read("workflows/ci.yml").split("\n  pr-review:\n")[1].split(/\n {2}[a-z-]+:\n/)[0]
  assert.match(job, /review-only: 'true'/)
  const setup = read("actions/agent-setup/action.yml")
  assert.deepEqual(setup.match(/permission-[a-z-]+: \$\{\{ inputs\.review-only == 'true' && '\w+'/g).map(l => l.replace(/:.*&& /, " ")), [
    "permission-contents 'read'",
    "permission-pull-requests 'write'",
  ])
  assert.match(setup, /persist-credentials: \$\{\{ inputs\.review-only != 'true' \}\}/)
})

// v1 of the token action reads none of its `permission-*` inputs, and says nothing.
test("no token is narrowed with a version of the action that ignores it", () => {
  for (const file of readdirSync(here(""), { recursive: true }).filter(f => /\.ya?ml$/.test(f))) {
    for (const step of read(file).split(/\n(?= *- )/)) {
      if (!/create-github-app-token@/.test(step) || !/^ +permission-[a-z-]+:/m.test(step)) continue
      assert.doesNotMatch(step, /create-github-app-token@v1\b/, file)
    }
  }
})
