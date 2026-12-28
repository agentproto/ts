import assert from "node:assert/strict"
import { test } from "node:test"
import { LANES, planScope } from "./scope.mjs"

test("an unrelated PR is out of scope and runs nothing", () => {
  const r = planScope({ changed: ["packages/voice/src/index.ts", "apps/web/page.tsx", "README.md"] })
  assert.equal(r.inScope, false)
  assert.deepEqual(r.adapters, [])
})

test("integration code runs every lane", () => {
  for (const f of [
    "packages/harness/src/define-agent-cli.ts",
    "packages/acp/src/client/index.ts",
    "packages/sandbox-e2b/src/provider.ts",
    "packages/sandbox-computer/src/provider.ts",
    "packages/runtime/src/sessions/sessions.ts",
    "packages/runtime/src/lifecycle/restart-core.ts",
    "packages/runtime/src/sandbox/agent-session-proxy.ts",
    "packages/runtime/src/lifecycle/turn-retry.ts",
    "scripts/conformance/run.mjs",
    ".github/workflows/harness-conformance.yml",
  ]) {
    const r = planScope({ changed: [f] })
    assert.equal(r.inScope, true, f)
    assert.deepEqual(r.adapters, LANES, f)
  }
})

test("runtime code the suite does not exercise is out of scope", () => {
  assert.equal(planScope({ changed: ["packages/runtime/src/cron-tools.ts"] }).inScope, false)
})

test("a lane adapter change or a pin bump runs that lane only", () => {
  assert.deepEqual(planScope({ changed: ["adapters/opencode/src/index.ts"] }).adapters, ["opencode"])
  assert.deepEqual(planScope({ changed: ["adapters/claude-code/package.json"], bumped: ["claude-code"] }).adapters, ["claude-code"])
  assert.deepEqual(planScope({ changed: [], bumped: ["mastracode"] }).adapters, ["mastracode"])
  assert.equal(planScope({ changed: ["adapters/codex/src/index.ts"] }).inScope, false)
})

test("tests and docs alone never put a PR in scope", () => {
  const r = planScope({
    changed: ["packages/runtime/src/__tests__/sessions.test.ts", "adapters/opencode/README.md", "packages/harness/src/x.test.ts"],
  })
  assert.equal(r.inScope, false)
})

test("the conformance label and a manual dispatch force a full run", () => {
  assert.deepEqual(planScope({ changed: [], labels: ["conformance"] }), { inScope: true, adapters: LANES, reason: 'label "conformance"' })
  assert.equal(planScope({ changed: [], manual: true }).inScope, true)
  assert.equal(planScope({ changed: [], labels: ["docs"] }).inScope, false)
})

test("a draft PR runs nothing and says so instead of reporting a pass", () => {
  const r = planScope({ changed: ["packages/harness/src/define-agent-cli.ts"], draft: true, action: "synchronize" })
  assert.equal(r.inScope, false)
  assert.deepEqual(r.adapters, [])
  assert.match(r.reason, /not run on drafts/)
})

test("ready_for_review runs the same full plan as synchronize", () => {
  for (const changed of [["packages/harness/src/define-agent-cli.ts"], ["packages/runtime/src/spawn/index.ts"], ["packages/acp/src/client/index.ts"]]) {
    const sync = planScope({ changed, action: "synchronize", draft: false })
    const ready = planScope({ changed, action: "ready_for_review", draft: false })
    assert.deepEqual(ready, sync, changed.join(","))
    assert.equal(ready.inScope, true, changed.join(","))
    assert.deepEqual(ready.adapters, LANES, changed.join(","))
  }
})

test("a lane-only change stays that lane when the PR is marked ready", () => {
  const ready = planScope({ changed: ["adapters/opencode/src/index.ts"], action: "ready_for_review", draft: false })
  assert.equal(ready.inScope, true)
  assert.deepEqual(ready.adapters, ["opencode"])
})

test("an added label never narrows an in-scope tree", () => {
  // Regression: narrowing here cancelled the in-scope run (same concurrency
  // group) and left a green `gate` on a head whose matrix never ran.
  const changed = ["packages/harness/src/define-agent-cli.ts"]
  for (const labelAdded of ["agentflow-approved", "docs", "agentflow:ack"]) {
    const r = planScope({ changed, action: "labeled", labelAdded, draft: false })
    assert.equal(r.inScope, true, labelAdded)
    assert.deepEqual(r.adapters, LANES, labelAdded)
  }
})

test("an added label never narrows a conformance-labelled PR", () => {
  // The conformance label always widens to every lane, even on an unrelated
  // labeled event and even when the tree alone would stay narrower.
  const unrelated = ["packages/voice/src/index.ts"]
  const labeled = planScope({ changed: unrelated, labels: ["conformance"], action: "labeled", labelAdded: "docs" })
  assert.equal(labeled.inScope, true)
  assert.deepEqual(labeled.adapters, LANES)
  const relevant = ["adapters/opencode/src/index.ts"]
  assert.deepEqual(planScope({ changed: relevant, labels: ["conformance"], action: "labeled", labelAdded: "docs" }).adapters, LANES)
  // ...and on any other event, the label still forces every lane.
  assert.deepEqual(planScope({ changed: unrelated, labels: ["conformance"], action: "synchronize" }).adapters, LANES)
})

test("the conformance label still runs the matrix on a draft", () => {
  const r = planScope({ changed: [], labels: ["conformance"], draft: true, action: "synchronize" })
  assert.equal(r.inScope, true)
  assert.deepEqual(r.adapters, LANES)
})
