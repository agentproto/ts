import assert from "node:assert/strict"
import { test } from "node:test"
import { makeCell, CONTRACT_VERSION } from "./contract.mjs"
import { mergeResults } from "./merge.mjs"
import { OWN_JOB, planMatrix } from "./matrix.mjs"

test("each adapter is one job, a listed adapter also gets its own-job scenarios in a second box", () => {
  const { include } = planMatrix({ adapters: ["opencode", "claude-code", "mastracode"], bumped: ["opencode", "mastracode"] })
  assert.deepEqual(include.map((j) => j.name), ["opencode", "opencode C25", "claude-code", "mastracode"])
  const [core, own] = include
  assert.ok(!core.scenarios.split(",").includes("C25"))
  assert.equal(own.scenarios, "C25")
  assert.equal(core.bumped, "opencode")
  assert.equal(own.bumped, "", "a bumped adapter's pass is judged on its first job")
  assert.equal(include[3].bumped, "mastracode")
  assert.equal(new Set(include.map((j) => j.key)).size, include.length)
  for (const j of include) assert.match(j.key, /^[a-z0-9-]+$/)
})

test("every default scenario of every adapter lands in exactly one job", () => {
  const all = planMatrix({ adapters: ["claude-code"] }).include[0].scenarios.split(",")
  const split = planMatrix({ adapters: ["opencode"] }).include.flatMap((j) => j.scenarios.split(","))
  assert.deepEqual([...split].sort(), [...all].sort())
})

test("first-party ACP lanes cover boot, a turn, and session memory by default", () => {
  const adapters = ["claude-code-cloud", "claude-sdk", "mastra-agent"]
  assert.deepEqual(planMatrix({ adapters }).include.map(({ adapter, scenarios }) => [adapter, scenarios]),
    adapters.map((adapter) => [adapter, "C02,C11,C20"]))
})

test("an explicit scenario list is honoured, and a list without the own-job scenario is not split", () => {
  assert.deepEqual(planMatrix({ adapters: ["opencode"], scenarios: ["C10", "C11"] }).include.map((j) => j.scenarios), ["C10,C11"])
  assert.deepEqual(planMatrix({ adapters: ["opencode"], scenarios: ["C25"] }).include.map((j) => j.scenarios), ["C25"])
  assert.deepEqual(OWN_JOB.opencode, ["C25"])
})

const result = (cells, extra = {}) => ({
  contractVersion: CONTRACT_VERSION,
  placement: "e2b",
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:05:00.000Z",
  commit: "abc",
  boxes: {},
  adapters: {},
  cells,
  gate: { ok: true, reasons: [], bumped: [] },
  ...extra,
})

test("merging jobs rebuilds one result and recomputes the gate over all the cells", () => {
  const a = result([makeCell({ adapter: "opencode", scenario: "C10", status: "pass" })], { boxes: { opencode: { sandboxId: "b1" } }, adapters: { opencode: { model: "m", costUsd: 0.01 } }, gate: { ok: true, reasons: [], bumped: ["opencode"] } })
  const b = result([makeCell({ adapter: "opencode", scenario: "C25", status: "fail", error: "boom" })], { boxes: { opencode: { sandboxId: "b2" } }, adapters: { opencode: { model: "m", costUsd: 0.02 } }, finishedAt: "2026-01-01T00:09:00.000Z", gate: { ok: false, reasons: ["x"], bumped: [] } })
  const m = mergeResults([a, b])
  assert.equal(m.cells.length, 2)
  assert.equal(m.finishedAt, "2026-01-01T00:09:00.000Z")
  assert.deepEqual(Object.keys(m.boxes).length, 2)
  assert.ok(Math.abs(m.totalCostUsd - 0.03) < 1e-9)
  assert.equal(m.gate.ok, false)
  assert.deepEqual(m.gate.bumped, ["opencode"])
  assert.throws(() => mergeResults([]), /no result/)
})
