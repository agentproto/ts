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
