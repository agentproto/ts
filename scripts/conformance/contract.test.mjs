import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import {
  SCENARIOS,
  SCENARIO_IDS,
  firstErrorLine,
  gateCell,
  gateVerdict,
  applyKnownFailures,
  isQuota,
  isTransient,
  readKnownFailures,
  makeCell,
  manifestCapabilities,
  renderMatrix,
  runtimeCapabilities,
  scenarioById,
  validateResult,
} from "./contract.mjs"

const acpHandle = {
  id: "acpy",
  protocol: "acp",
  bin: "npx",
  bin_args: ["-y", "@scope/acpy@1.2.3", "acp"],
  install: [{ method: "npm", package: "@scope/acpy@1.2.3", global: true }],
  capabilities: { streaming: true, tool_calls: true, resumable: true, hooks: [{ event: "turn-end" }] },
  session: { mode: "persistent", context_carryover: true },
  models: { default: "p/m1", allowed: ["p/m1", "p/m2"] },
  auth: { state: { env: ["P_API_KEY"] } },
}
const printHandle = {
  id: "printy",
  protocol: "print",
  bin: "printy",
  install: [{ method: "curl", url: "https://x" }],
  capabilities: { streaming: false },
  session: { mode: "ephemeral", context_carryover: false },
  continuation: { supported: ["none"] },
  print: { event_schema: "mastra-jsonl" },
}

test("the catalogue lists C01..C61 exactly once, each with a tier, gate and delivery step", () => {
  const expected = ["C01", "C02", "C03", "C10", "C11", "C12", "C13", "C14", "C20", "C21", "C22", "C23", "C24", "C25", "C30", "C31", "C32", "C40", "C41", "C42", "C43", "C50", "C51", "C52", "C60", "C61"]
  assert.deepEqual(SCENARIO_IDS, expected)
  for (const s of SCENARIOS) {
    assert.match(s.tier, /^T[0-6]$/)
    assert.equal(typeof s.gate, "function")
    assert.ok(s.gateSource, s.id)
  }
  // step 1 = T0, T1, T2
  assert.deepEqual(SCENARIOS.filter((s) => s.step === 1).map((s) => s.tier).filter((t, i, a) => a.indexOf(t) === i), ["T0", "T1", "T2"])
})

test("capabilities are read from the manifest", () => {
  const caps = manifestCapabilities(acpHandle)
  assert.deepEqual(caps.npmPin, { package: "@scope/acpy", version: "1.2.3" })
  assert.equal(caps.streaming, true)
  assert.equal(caps.usage, true)
  assert.equal(caps.apiKeyAuth, true)
  assert.equal(caps.multiTurn, true)
  assert.deepEqual(caps.hooks, ["turn-end"])
  const p = manifestCapabilities(printHandle)
  assert.equal(p.npmPin, null)
  assert.equal(p.usage, false)
  assert.match(p.usageReason, /mastra-jsonl/)
  assert.equal(p.multiTurn, false)
  assert.equal(p.models, false)
})

test("gates decide n/a with the manifest reason; later-step scenarios are skipped, never pass", () => {
  const p = manifestCapabilities(printHandle)
  assert.deepEqual(gateCell(scenarioById("C02"), p), { applies: false, status: "n/a", reason: 'protocol is "print", not ACP' })
  assert.equal(gateCell(scenarioById("C10"), p).status, "n/a")
  assert.equal(gateCell(scenarioById("C11"), p).applies, true)
  assert.deepEqual(gateCell(scenarioById("C30"), manifestCapabilities(acpHandle)), {
    applies: false,
    status: "skipped",
    reason: "not implemented (delivery step 2)",
  })
})

test("posture gate reads runtime enforcement: prompt-advisory is not enforcement", () => {
  const advisory = runtimeCapabilities({ canonicalPostureEnforcement: { default: "none", plan: "prompt-advisory", "read-only": "prompt-advisory" } }, {})
  const caps = manifestCapabilities(acpHandle, advisory)
  const cell = gateCell(scenarioById("C25"), caps)
  assert.equal(cell.status, "n/a")
  assert.match(cell.reason, /no posture is enforced \(plan: prompt-advisory/)
  const native = runtimeCapabilities({ canonicalPostureEnforcement: { plan: "native", bypass: "spawn-config" } }, { capabilities: { steering: true } })
  assert.deepEqual(native.enforcedPostures, ["plan", "bypass"])
  assert.equal(native.steering, true)
  assert.equal(gateCell(scenarioById("C25"), manifestCapabilities(acpHandle, native)).applies, true)
})

test("a fail cell must carry its first error line, n/a and skipped a reason", () => {
  assert.throws(() => makeCell({ adapter: "a", scenario: "C10", status: "fail" }), /first error line/)
  assert.throws(() => makeCell({ adapter: "a", scenario: "C10", status: "n/a" }), /needs a reason/)
  assert.throws(() => makeCell({ adapter: "a", scenario: "C10", status: "ok" }), /bad status/)
  assert.equal(makeCell({ adapter: "a", scenario: "C10", status: "pass" }).status, "pass")
})

test("firstErrorLine finds the error, strips ANSI, never returns a bare exit code when a message exists", () => {
  assert.equal(firstErrorLine("\u001b[2mstarting\u001b[0m\n\u001b[31m[error] Invalid API key\u001b[0m\nexited 1"), "[error] Invalid API key")
  assert.equal(firstErrorLine("just text"), "just text")
  assert.equal(firstErrorLine(""), null)
})

test("gate: any fail fails; a bumped adapter needs at least one pass", () => {
  const cells = [
    makeCell({ adapter: "a", scenario: "C10", status: "pass" }),
    makeCell({ adapter: "b", scenario: "C10", status: "skipped", reason: "free quota" }),
  ]
  assert.deepEqual(gateVerdict(cells, ["a"]), { ok: true, reasons: [] })
  assert.match(gateVerdict(cells, ["b"]).reasons[0], /b: harness version changed but no scenario passed/)
  const failed = [...cells, makeCell({ adapter: "a", scenario: "C11", status: "fail", error: "turn ended error" })]
  assert.equal(gateVerdict(failed).ok, false)
})

test("validateResult and the JSON schema agree on the required shape; the matrix renders every cell", () => {
  const schema = JSON.parse(readFileSync(new URL("./conformance-result.schema.json", import.meta.url), "utf8"))
  assert.deepEqual(schema.properties.cells.items.properties.status.enum, ["pass", "fail", "n/a", "skipped"])
  assert.equal(schema.properties.contractVersion.const, 1)
  const cells = [
    makeCell({ adapter: "a", scenario: "C10", status: "pass" }),
    makeCell({ adapter: "a", scenario: "C25", status: "n/a", reason: "no posture is enforced" }),
  ]
  const result = validateResult({ contractVersion: 1, placement: "e2b", startedAt: new Date().toISOString(), cells, gate: gateVerdict(cells), bundle: { commit: "abc" } })
  const md = renderMatrix(result)
  assert.match(md, /\| C10 streaming \| pass \|/)
  assert.match(md, /\| a \| C25 \| n\/a \| no posture is enforced \|/)
  assert.match(md, /Commit under test: `abc`/)
  assert.ok(!md.includes(String.fromCharCode(0x2014)), "no em dash")
  assert.throws(() => validateResult({ ...result, cells: [{ adapter: "a", scenario: "C99", status: "pass" }] }), /unknown scenario/)
})

test("one retry only for known transient harness errors; a quota hit is a skip; flaky is a retried pass", () => {
  assert.equal(isTransient("Internal error: OpenCode service failure"), true)
  assert.equal(isTransient("Invalid API key"), false)
  // opencode's request-handler dump: only the exact -32603 + "Internal error"
  // pair retries; the bare opening line or another code/refusal must not.
  const opencodeDump = [
    "Error handling request {",
    "  jsonrpc: '2.0',",
    "  id: 3,",
    "  method: 'session/prompt',",
    "  params: { sessionId: 'sess-1' }",
    "} { code: -32603, message: 'Internal error', data: { details: 'boom' } }",
  ].join("\n")
  assert.equal(isTransient(opencodeDump), true)
  assert.equal(isTransient("Error handling request {"), false)
  assert.equal(isTransient(opencodeDump.replace("-32603", "-32602").replace("Internal error", "Invalid params")), false)
  assert.equal(isTransient(opencodeDump.replace("Internal error", "Unauthorized")), false)
  assert.equal(isTransient(opencodeDump.replace("-32603", "-32001")), false)
  assert.equal(isQuota("Free usage limit reached. Try again later."), true)
  const flaky = makeCell({ adapter: "opencode", scenario: "C20", status: "pass", flaky: true, flakyError: "Internal error: OpenCode service failure" })
  assert.equal(flaky.flaky, true)
  assert.throws(() => makeCell({ adapter: "a", scenario: "C20", status: "fail", error: "x", flaky: true, flakyError: "y" }), /flaky is only a pass/)
  const cells = [flaky]
  const md = renderMatrix({ contractVersion: 1, placement: "e2b", startedAt: "", cells, gate: gateVerdict(cells) })
  assert.match(md, /\| C20 memory \| pass \(flaky\) \|/)
  assert.match(md, /passed on retry after: Internal error: OpenCode service failure/)
})

test("C03 MCP mount applies to ACP arms and is n/a for a print arm", () => {
  assert.equal(gateCell(scenarioById("C03"), manifestCapabilities(acpHandle)).applies, true)
  assert.match(gateCell(scenarioById("C03"), manifestCapabilities(printHandle)).reason, /receives no session mcpServers/)
})

test("a known failure stays fail in the matrix but does not fail the gate; an entry needs an issue URL", () => {
  assert.throws(() => readKnownFailures([{ adapter: "opencode", scenario: "C12", match: "x" }]), /issue must be a GitHub issue URL/)
  const known = readKnownFailures([{ adapter: "opencode", scenario: "C12", match: "model-less spawn", issue: "https://github.com/agentproto/ts/issues/1" }])
  const cells = applyKnownFailures(
    [
      makeCell({ adapter: "opencode", scenario: "C12", status: "fail", error: "a model-less spawn hung" }),
      makeCell({ adapter: "opencode", scenario: "C11", status: "fail", error: "turn ended error" }),
    ],
    known,
  )
  assert.equal(cells[0].knownIssue, "https://github.com/agentproto/ts/issues/1")
  assert.equal(cells[1].knownIssue, undefined)
  assert.deepEqual(gateVerdict([cells[0]]), { ok: true, reasons: [] })
  assert.equal(gateVerdict(cells).ok, false)
  const md = renderMatrix({ contractVersion: 1, placement: "e2b", startedAt: "", cells: [cells[0]], gate: gateVerdict([cells[0]]) })
  assert.match(md, /\*\*FAIL\*\* \(known: 1\)/)
})

test("a known failure scoped to a placement does not absorb the same error elsewhere", () => {
  const known = readKnownFailures([{ adapter: "opencode", scenario: "C24", match: "was not applied", placement: "e2b", issue: "https://github.com/agentproto/ts/issues/1" }])
  const cell = makeCell({ adapter: "opencode", scenario: "C24", status: "fail", error: "agent_set_model x was not applied: not-supported" })
  assert.equal(applyKnownFailures([cell], known, "e2b")[0].knownIssue, "https://github.com/agentproto/ts/issues/1")
  assert.equal(applyKnownFailures([cell], known, "local")[0].knownIssue, undefined)
})

test("the committed known-failures.json covers the mastracode exit-code-1 lanes without touching other adapters", () => {
  const known = readKnownFailures(JSON.parse(readFileSync(new URL("./known-failures.json", import.meta.url), "utf8")))
  for (const scenario of ["C10", "C11", "C12", "C14", "C20", "C22"]) {
    const cell = makeCell({ adapter: "mastracode", scenario, status: "fail", error: "mastracode exited with code 1" })
    assert.equal(applyKnownFailures([cell], known, "e2b")[0].knownIssue, "https://github.com/agentproto/ts/issues/3155", `${scenario} should be known`)
    const other = makeCell({ adapter: "claude-code", scenario, status: "fail", error: "mastracode exited with code 1" })
    assert.equal(applyKnownFailures([other], known, "e2b")[0].knownIssue, undefined, `${scenario} must not absorb another adapter`)
  }
})

test("the committed known-failures.json also absorbs the mastracode import failure and the opencode provider error", () => {
  const known = readKnownFailures(JSON.parse(readFileSync(new URL("./known-failures.json", import.meta.url), "utf8")))
  const importError = "SyntaxError: The requested module '@mastra/core/llm/reasoning' does not provide an export named 'ACCOUNT_SWITCH_PART_TYPE'"
  for (const scenario of ["C10", "C11", "C12", "C20", "C22"]) {
    const cell = makeCell({ adapter: "mastracode", scenario, status: "fail", error: importError })
    assert.equal(applyKnownFailures([cell], known, "e2b")[0].knownIssue, "https://github.com/agentproto/ts/issues/3155", `${scenario} should be known`)
  }
  const auth = makeCell({ adapter: "mastracode", scenario: "C14", status: "fail", error: "error is not classified as an auth failure: file:///x.js:9" })
  assert.equal(applyKnownFailures([auth], known, "e2b")[0].knownIssue, "https://github.com/agentproto/ts/issues/3155")
  for (const scenario of ["C20", "C21", "C22"]) {
    const cell = makeCell({ adapter: "opencode", scenario, status: "fail", error: "AI_APICallError: messages[2].reasoning_details: cannot preserve this message field across protocols" })
    assert.equal(applyKnownFailures([cell], known, "e2b")[0].knownIssue, "https://github.com/agentproto/ts/issues/3287", `${scenario} should be known`)
  }
  const other = makeCell({ adapter: "claude-code", scenario: "C20", status: "fail", error: importError })
  assert.equal(applyKnownFailures([other], known, "e2b")[0].knownIssue, undefined)
})
