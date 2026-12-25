import assert from "node:assert/strict"
import { test } from "node:test"
import { closure } from "./bundle.mjs"
import { laneModels, loadModelLists, zeroCostClause } from "./models.mjs"
import { buildLane, catalogZeroCostModels, mapLimit, mastracodeAppDataDir, mastracodeLane } from "./run.mjs"
import { capOpenRouterOutput } from "./mastracode-openrouter-cap.mjs"
import { firstErrorLine, makeCell, renderMatrix } from "./contract.mjs"
import { COUNT_TO, interruptRetryable, HANDSHAKE_SCRIPT, boxHandshakeHandle, c12Model, diffHandshakes, handshakeArgv, handshakeCommand, judgeCounting, judgeDefaultTurn, parseHandshake, postureEvidence, promptTurn, providerOf, refusalForOtherProvider, sameModel, sessionRecords, steeringVerdict, summarizeTurn, turnFailure } from "./scenarios.mjs"

const count = (n = COUNT_TO) => Array.from({ length: n }, (_, i) => i + 1).join(" ")

test("C10 judge: a clean count passes and a model slip is tolerated", () => {
  assert.equal(judgeCounting(count()), null)
  assert.equal(judgeCounting(count().replace(" 20 ", " ")), null)
})

test("C10 judge: the harness breaks it exists to catch all fail", () => {
  // mastracode 0.50 + the cumulative mapper: an empty reply
  assert.match(judgeCounting(""), /EMPTY reply/)
  // cumulative text re-emitted as deltas: the start repeats
  assert.match(judgeCounting(`1 2 3 4 5 6 ${count()}`), /duplicated text/)
  // a truncated stream
  assert.match(judgeCounting(count(60)), /covers 40% /)
})

test("a turn summary reads the transcript records a user sees", () => {
  const records = [
    { kind: "user-prompt", text: "x" },
    { kind: "text-delta", text: "1 2" },
    { kind: "text-delta", text: " 3" },
    { kind: "usage_update", used: 120, model: "opencode/big-pickle" },
    { kind: "usage_update", used: 140, cost: { amount: 0.001 }, model: "opencode/big-pickle" },
    { kind: "turn-end", reason: "completed" },
    { kind: "usage_snapshot", model: "opencode/big-pickle", costUsd: 0.001, source: "adapter" },
  ]
  const s = summarizeTurn(records)
  assert.equal(s.text, "1 2 3")
  assert.equal(s.deltaCount, 2)
  assert.deepEqual(s.turnEnds, ["completed"])
  assert.equal(s.reportedModel, "opencode/big-pickle")
  assert.equal(s.tokens, 140)
  assert.equal(s.costUsd, 0.001)
  assert.equal(turnFailure({ ...s, timedOut: false }), null)
  const errored = summarizeTurn([{ kind: "error", error: { message: "Internal error: OpenCode service failure" } }, { kind: "turn-end", reason: "error" }])
  assert.equal(turnFailure({ ...errored, timedOut: false }), "Internal error: OpenCode service failure")
})

test("the transcript reader reaches turn-end records beyond the first page", async (t) => {
  const firstPage = Array.from({ length: 500 }, (_, index) => ({ kind: "text-delta", text: "x", seq: index * 2 + 1 }))
  const turnEnd = { kind: "turn-end", reason: "completed", seq: 1001 }
  const cursors = []
  t.mock.method(globalThis, "fetch", async (url) => {
    const since = Number(new URL(url).searchParams.get("since"))
    cursors.push(since)
    return Response.json(since === 0
      ? { events: firstPage, complete: false, nextSeq: 999 }
      : { events: [turnEnd], complete: true, nextSeq: 1001 })
  })

  const records = await sessionRecords({ daemon: { port: 18790, token: "test" } }, "sess_test")
  assert.deepEqual(cursors, [0, 999])
  assert.deepEqual(records, [...firstPage, turnEnd])
  assert.deepEqual(summarizeTurn(records).turnEnds, ["completed"])
})

test("a stalled turn is stopped and dropped from the shared session", async (t) => {
  // No records ever arrive, so the turn times out. Left alone the session
  // stays busy and the next scenarios on it queue behind the stall.
  t.mock.method(globalThis, "fetch", async () => Response.json({ events: [], complete: true, nextSeq: 0 }))
  const calls = []
  const ctx = {
    daemon: { port: 18790, token: "test", call: async (name, args) => (calls.push([name, args]), {}) },
    lane: {},
    shared: { main: { id: "sess_main" }, mainTurn: { cached: true } },
  }

  const turn = await promptTurn(ctx, "sess_main", "hi", { timeoutMs: 0 })

  assert.equal(turn.timedOut, true)
  assert.equal(turn.sessionKilledAfterTimeout, true)
  assert.ok(calls.some(([name, args]) => name === "agent_kill" && args.sessionId === "sess_main"))
  assert.equal(ctx.shared.main, undefined)
  // The failed turn stays cached so C11/C12/C13 report the same timeout.
  assert.deepEqual(ctx.shared.mainTurn, { cached: true })
})

test("a settled turn is left running", async (t) => {
  // The first read is promptTurn's pre-prompt snapshot; the turn-end appears
  // only after the prompt is sent.
  let reads = 0
  t.mock.method(globalThis, "fetch", async () => Response.json(reads++
    ? { events: [{ kind: "turn-end", reason: "completed", seq: 1 }], complete: true, nextSeq: 1 }
    : { events: [], complete: true, nextSeq: 0 }))
  const calls = []
  const ctx = {
    daemon: { port: 18790, token: "test", call: async (name, args) => (calls.push([name, args]), {}) },
    lane: {},
    shared: { main: { id: "sess_main" } },
  }

  const turn = await promptTurn(ctx, "sess_main", "hi", { timeoutMs: 0 })

  assert.equal(turn.timedOut, false)
  assert.equal(turn.sessionKilledAfterTimeout, undefined)
  assert.ok(!calls.some(([name]) => name === "agent_kill"))
  assert.deepEqual(ctx.shared.main, { id: "sess_main" })
})

test("C22: an answered follow-up passes even if an earlier turn in the window errored", () => {
  // opencode's free model returned -32603 "Internal error" on the first turn;
  // the daemon queued the steer and the marker still arrived. The steering
  // contract held, so the cell passes and keeps the error as evidence.
  const answered = summarizeTurn([
    { kind: "text-delta", text: "one two three" },
    { kind: "error", error: { message: "Error handling request {" } },
    { kind: "turn-end", reason: "error" },
    { kind: "text-delta", text: " ORCA-1" },
    { kind: "turn-end", reason: "completed" },
  ])
  const ok = steeringVerdict(answered, { sent: true, marker: "ORCA-1", declaredSteering: false })
  assert.equal(ok.status, "pass")
  assert.equal(ok.evidence.answered, true)
  assert.equal(ok.evidence.delivery, "queued as the next turn")
  assert.match(ok.evidence.incidentalError, /Error handling request/)

  // Never answered: still a fail, carrying the error text.
  const missed = steeringVerdict(
    summarizeTurn([{ kind: "text-delta", text: "one two" }, { kind: "error", error: { message: "boom" } }, { kind: "turn-end", reason: "error" }]),
    { sent: true, marker: "ORCA-1", declaredSteering: false },
  )
  assert.equal(missed.status, "fail")
  assert.match(missed.error, /boom/)

  // Nothing streamed to steer into.
  const none = steeringVerdict(summarizeTurn([{ kind: "turn-end", reason: "error" }]), { sent: false, marker: "ORCA-1", declaredSteering: false })
  assert.equal(none.status, "fail")
  assert.match(none.error, /streamed no text/)

  // Timeout keeps the #3125 message the known-failures entry matches.
  const timeout = steeringVerdict({ ...summarizeTurn([]), timedOut: true, turnEnds: [] }, { sent: true, marker: "ORCA-1", declaredSteering: false })
  assert.equal(timeout.status, "fail")
  assert.match(timeout.error, /follow-up was not answered within 240s/)
})

test("a structured provider error takes precedence over stderr download progress", () => {
  const turn = summarizeTurn([{
    kind: "error",
    error: { message: "No available endpoints", data: { stderr: "Downloading embedding model..." } },
  }])
  assert.equal(firstErrorLine(turn.errors), "Error: No available endpoints")
})

test("a print arm's own stderr leads the error text, not the bare exit code", () => {
  const s = summarizeTurn([
    { kind: "error", error: { message: "mastracode exited with code 1", data: { stderr: "ProviderAuthRequiredError: Not logged in to Anthropic." } } },
    { kind: "turn-end", reason: "error" },
  ])
  assert.match(s.errors, /^ProviderAuthRequiredError: Not logged in to Anthropic\./)
  assert.equal(turnFailure({ ...s, timedOut: false }), s.errors)
})

test("model ids compare across provider prefixes and routes", () => {
  assert.equal(sameModel("anthropic/claude-haiku-5-5", "claude-haiku-5-5"), true)
  assert.equal(sameModel("opencode/big-pickle", "opencode/flint-40b"), false)
  assert.equal(sameModel(null, "x"), false)
})

test("the on-demand zero-cost run lists only zero-priced models the pinned catalog reports, sorted, capped", () => {
  const block = (id, input, status = "active") => `${id}\n${JSON.stringify({ id, status, cost: { input, output: input } }, null, 2)}\n`
  const listing = [block("p/zeta", 0), block("p/alpha", 0), block("p/paid-model", 3), block("p/old", 0, "deprecated"), block("p/mid", 0)].join("")
  assert.deepEqual(catalogZeroCostModels(listing), ["p/alpha", "p/mid"])
  assert.deepEqual(catalogZeroCostModels(listing, 5), ["p/alpha", "p/mid", "p/zeta"])
  assert.deepEqual(catalogZeroCostModels(block("p/paid-model", 3)), [])
})

test("mapLimit preserves input order and never exceeds its concurrency cap", async () => {
  const items = Array.from({ length: 7 }, (_, i) => i)
  let inFlight = 0
  let peak = 0
  const out = await mapLimit(items, 2, async (n) => {
    inFlight++
    peak = Math.max(peak, inFlight)
    await new Promise((r) => setTimeout(r, 5))
    inFlight--
    return n * 2
  })
  assert.deepEqual(out, items.map((n) => n * 2))
  assert.ok(peak <= 2, `peak concurrency ${peak} exceeded 2`)
  assert.deepEqual(await mapLimit([], 3, async () => 1), [])
  // A rejection is rethrown after the started work settles.
  await assert.rejects(
    () => mapLimit([1, 2, 3], 3, async (n) => { if (n === 2) throw new Error("boom"); return n }),
    /boom/,
  )
})

test("MastraCode caps only OpenRouter chat POSTs and preserves smaller limits", () => {
  const post = (body) => ({ method: "POST", body: JSON.stringify(body) })
  const fetch = capOpenRouterOutput((_url, options) => JSON.parse(options.body))
  const chat = "https://openrouter.ai/api/v1/chat/completions"
  assert.deepEqual(fetch(chat, post({ model: "qwen/qwen4-35b-a3b" })), {
    model: "qwen/qwen4-35b-a3b",
    max_tokens: 4096,
  })
  assert.equal(fetch(chat, post({ max_tokens: 65536 })).max_tokens, 4096)
  assert.equal(fetch(chat, post({ max_tokens: 128 })).max_tokens, 128)
  assert.equal(fetch("https://example.test/chat/completions", post({ max_tokens: 65536 })).max_tokens, 65536)
  assert.deepEqual(fetch(chat, post({
    messages: [{ role: "user", content: "Remember the code word." }],
    tools: [{ type: "function", function: { name: "test_tool" } }],
    tool_choice: "auto",
    parallel_tool_calls: true,
  })), {
    messages: [{ role: "user", content: "Remember the code word." }],
    max_tokens: 4096,
  })
})

test("mastracode lane requires an OpenRouter key for its paid defaults", () => {
  assert.match(mastracodeLane().skip, /^no credential:/)
  const lane = mastracodeLane({ OPENROUTER_API_KEY: "k2" })
  // Paid ids only: a `:free` variant is rate limited upstream and fails the
  // lane at random (C20 among others).
  assert.match(lane.model, /^openrouter\/qwen\//)
  assert.match(lane.altModel, /^openrouter\//)
  for (const id of [lane.model, lane.altModel]) {
    assert.doesNotMatch(id, /:free$/)
  }
  assert.notEqual(lane.altModel, lane.model)
  assert.ok(!/anthropic|claude|haiku|opencode/i.test(JSON.stringify(lane)))
  assert.ok(lane.maxCostUsd > 0.25, "the lane needs more than the suite-wide per-session cap")
  assert.deepEqual(lane.passthrough, [
    "OPENROUTER_API_KEY",
    "MASTRA_APP_DATA_DIR",
    "MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY",
    "MASTRACODE_DISABLE_TITLE_GENERATION",
    "NODE_OPTIONS",
  ])
  assert.equal(mastracodeAppDataDir("abc"), "/tmp/agentproto-mastracode-conformance-abc")
  assert.notEqual(mastracodeAppDataDir("abc"), mastracodeAppDataDir("def"))
})

test("handshake: the command pipes initialize into the pinned spawn, parse and diff work", () => {
  const handle = { bin: "npx", bin_args: ["-y", "opencode-ai@1.19.6", "acp"] }
  assert.deepEqual(handshakeArgv(handle), ["npx", "-y", "opencode-ai@1.19.6", "acp"])
  assert.deepEqual(handshakeArgv(handle, { versionOverride: "1.19.5" }), ["npx", "-y", "opencode-ai@1.19.5", "acp"])
  assert.equal(handshakeCommand(handle), `node /tmp/conformance-handshake.mjs '["npx","-y","opencode-ai@1.19.6","acp"]'`)
  const head = parseHandshake('noise\n{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true},"authMethods":[{"id":"a"}]}}')
  const base = { result: { protocolVersion: 1, agentCapabilities: { loadSession: false }, authMethods: [] } }
  assert.deepEqual(diffHandshakes(base, head), {
    "agentCapabilities.loadSession": { from: false, to: true },
    authMethods: { from: [], to: ["a"] },
  })
  assert.equal(parseHandshake("nothing"), null)
})

test("bundle closure follows runtime workspace deps and refuses a private package", () => {
  const pkgs = new Map([
    ["@x/cli", { pkg: { dependencies: { "@x/core": "workspace:*", lodash: "^4" } } }],
    ["@x/core", { pkg: { dependencies: {} } }],
    ["@x/adapter", { pkg: { dependencies: { "@x/core": "workspace:*" }, devDependencies: { "@x/tooling": "workspace:*" } } }],
    ["@x/tooling", { pkg: { private: true } }],
  ])
  assert.deepEqual(closure(pkgs, ["@x/cli", "@x/adapter"]), ["@x/adapter", "@x/cli", "@x/core"])
  pkgs.set("@x/cli", { pkg: { dependencies: { "@x/tooling": "workspace:*" } } })
  assert.throws(() => closure(pkgs, ["@x/cli"]), /private package/)
})

test("the handshake script is valid JavaScript", async () => {
  const { writeFileSync, mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const { execFileSync } = await import("node:child_process")
  const file = join(mkdtempSync(join(tmpdir(), "hs-")), "h.mjs")
  writeFileSync(file, HANDSHAKE_SCRIPT)
  execFileSync(process.execPath, ["--check", file])
})

test("C12: a model-less refusal about another provider is the silent vendor default, a refusal about the declared one is fine", () => {
  assert.equal(providerOf("anthropic/claude-sonnet-5-5"), "anthropic")
  assert.equal(providerOf("claude-haiku-5-5"), "anthropic")
  const mastracodeBefore = "Could not find API key process.env.OPENAI_API_KEY for model id openai/gpt-5.6-sol"
  assert.equal(refusalForOtherProvider(mastracodeBefore, "anthropic/claude-sonnet-5-5"), "openai")
  assert.equal(refusalForOtherProvider("Could not find API key ANTHROPIC_API_KEY for anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"), null)
})

test("C12: a missing declared model can be refused before a session starts", async () => {
  const model = "opencode/big-pickle"
  const defaultModel = "anthropic/claude-sonnet-5-5"
  const refusal = (id) => `agent_start: refusing to start on the default model — the requested model "${id}" was not applied (Invalid params: model not found: ${id}).`
  const run = (message) => c12Model({
    lane: { adapter: "opencode", model },
    caps: { defaultModel },
    shared: { mainTurn: { turnEnds: ["completed"], reportedModel: model, models: [model] } },
    placementArgs: () => ({}),
    daemon: { async call(tool, args) {
      assert.equal(tool, "agent_start")
      assert.equal(Object.hasOwn(args, "model"), false)
      throw new Error(message)
    } },
  })

  const result = await run(refusal(defaultModel))
  assert.equal(result.status, "pass")
  assert.equal(result.evidence.defaultRefusal, refusal(defaultModel))
  assert.equal((await run(refusal("anthropic/another-model"))).status, "fail")
  assert.equal((await run("agent_start: transport closed")).status, "fail")
})

const DECLARED = "anthropic/claude-sonnet-5-5"
const RAN = "opencode/big-pickle"
const NOT_FOUND = `Invalid params: model not found: ${DECLARED}`
const fallbackWarning = ({ requested = DECLARED, reason = NOT_FOUND, running = RAN } = {}) =>
  `[model] requested "${requested}" was not applied by the adapter (${reason}); the session is running "${running}".`
const judge = (descriptor, reported = RAN) => judgeDefaultTurn({ declared: DECLARED, reported, descriptor: { model: RAN, ...descriptor } })
const SILENT = /ran .*, not the declared default anthropic\/claude-sonnet-5-5 \(a silent vendor default\)/

test("C12: a fallback that names both models, for a declared model that does not exist here, is accepted", () => {
  const warning = fallbackWarning()
  assert.deepEqual(judge({ warnings: ["unrelated", warning] }), { fallback: { declared: DECLARED, ran: RAN, warning } })
  assert.deepEqual(judge({ warnings: [warning], modelApplyRejection: { requested: DECLARED, reason: NOT_FOUND } }).fallback?.ran, RAN)
})

test("C12: a fallback without a warning naming both models stays a silent vendor default", () => {
  assert.match(judge({}).error, SILENT)
  assert.match(judge({ warnings: ["[model] something else"] }).error, SILENT)
  assert.match(judge({ modelApplyRejection: { requested: DECLARED, reason: NOT_FOUND } }).error, SILENT)
  assert.match(judge({ warnings: [fallbackWarning({ requested: "anthropic/another" })] }).error, SILENT)
  assert.match(judge({ warnings: [`[model] requested "${DECLARED}" was not applied by the adapter (${NOT_FOUND}); the session is running the adapter's default model.`] }).error, SILENT)
})

test("C12: a turn that reports another model than the session recorded is refused", () => {
  assert.match(judge({ warnings: [fallbackWarning()] }, "opencode/other").error, SILENT)
  assert.match(judge({ model: "opencode/other", warnings: [fallbackWarning()] }).error, SILENT)
  assert.match(judge({ model: undefined, warnings: [fallbackWarning()] }).error, SILENT)
})

test("C12: a fallback for any other cause than a missing model is refused", () => {
  const others = [
    "429 Too Many Requests",
    "rate limit exceeded",
    "transport closed",
    "401 Unauthorized",
    `access denied for model ${DECLARED}`,
    "model not found",
    "model not found: anthropic/another",
    `model not found: ${DECLARED}-old`,
    `429 while loading: model not found: ${DECLARED}`,
  ]
  for (const reason of others) {
    assert.match(judge({ warnings: [fallbackWarning({ reason })] }).error, SILENT, reason)
  }
  // The structured cause wins over the text.
  assert.match(judge({ warnings: [fallbackWarning()], modelApplyRejection: { requested: DECLARED, reason: "429 Too Many Requests" } }).error, SILENT)
})

for (const [adapter, reason] of [
  ["opencode", `Invalid params: model not found: ${DECLARED}`],
  ["opencode, without the JSON-RPC prefix", `Model not found: ${DECLARED}`],
  ["claude-agent-acp", `Invalid value for config option model: ${DECLARED}`],
]) {
  test(`C12: a missing model in the words of ${adapter}`, () => {
    assert.equal(judge({ warnings: [fallbackWarning({ reason })] }).fallback?.ran, RAN)
  })
}

test("C12: the running, recorded and reported ids may differ by their provider prefix", () => {
  assert.equal(judge({ model: "big-pickle", warnings: [fallbackWarning()] }).fallback?.ran, RAN)
  assert.equal(judge({ warnings: [fallbackWarning()] }, "big-pickle").fallback?.ran, "big-pickle")
  // The declared model must be named exactly.
  assert.match(judge({ warnings: [fallbackWarning({ requested: "claude-sonnet-5-5" })] }).error, SILENT)
})

test("C12: the declared default still passes, and a turn with no model still fails", () => {
  assert.deepEqual(judge({}, DECLARED), {})
  assert.deepEqual(judge({}, "claude-sonnet-5-5"), {})
  assert.match(judge({ warnings: [fallbackWarning()] }, null).error, /without reporting its model/)
})

test("C12: a named fallback shows in the evidence and in the report", async () => {
  const warning = fallbackWarning()
  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    const events = calls++ === 0 ? [] : [{ kind: "usage_snapshot", model: RAN, source: "none" }, { kind: "turn-end", reason: "completed" }]
    return { ok: true, status: 200, json: async () => ({ events, complete: true }) }
  }
  try {
    const result = await c12Model({
      lane: { adapter: "opencode", model: RAN },
      caps: { defaultModel: DECLARED },
      shared: { mainTurn: { turnEnds: ["completed"], reportedModel: RAN, models: [RAN] } },
      sessions: [],
      placementArgs: () => ({}),
      daemon: { port: 1, token: "t", async call(tool) { return tool === "agent_start" ? { id: "s1", model: RAN, warnings: [warning] } : {} } },
    })
    assert.equal(result.status, "pass")
    assert.deepEqual(result.evidence.defaultFallback, { declared: DECLARED, ran: RAN, warning })
    const cell = makeCell({ adapter: "opencode", scenario: "C12", ...result })
    const report = renderMatrix({ placement: "e2b", cells: [cell], gate: { ok: true, reasons: [] } })
    assert.match(report, /C12 model \| pass \(see note\)/)
    assert.match(report, /named fallback: declared anthropic\/claude-sonnet-5-5, ran opencode\/big-pickle/)
  } finally {
    globalThis.fetch = original
  }
})

test("posture evidence lists tool calls, permission requests and the session mode, capped", () => {
  const records = [
    ...Array.from({ length: 12 }, (_, i) => ({ kind: "tool-call", toolCallId: `t${i}`, toolName: i === 0 ? "Write" : "Read" })),
    { kind: "tool-result", toolCallId: "t0", isError: false },
    { kind: "agent-prompt", toolCallId: "t0", options: [{ kind: "allow_once" }, { kind: "reject_once" }] },
    { kind: "notice", text: "mode changed" },
  ]
  const e = postureEvidence(records, { posture: "plan", mode: "plan" }, { postureEnforcement: "spawn-config" })
  assert.equal(e.toolCalls.length, 10)
  assert.deepEqual(e.toolCalls[0], { name: "Write", status: "ok" })
  assert.deepEqual(e.permissionRequests[0].options, ["allow_once", "reject_once"])
  assert.deepEqual(e.notices, ["mode changed"])
  assert.equal(e.session.posture, "plan")
  assert.equal(e.session.postureEnforcement, "spawn-config")
})

test("lane models are AIP-43 selector pins and a repo variable overrides one lane", () => {
  const doc = { lists: [{ id: "conformance-opencode", family: "model", ids: ["a/b", "a/c"] }, { id: "conformance-claude-code", family: "model", ids: ["x"] }] }
  assert.deepEqual(laneModels("opencode", {}, doc), { model: "a/b", altModel: "a/c" })
  assert.deepEqual(laneModels("claude-code", {}, doc), { model: "x", altModel: null })
  assert.deepEqual(laneModels("claude-code", { CONFORMANCE_MODEL_CLAUDE_CODE: "y", CONFORMANCE_ALT_MODEL_CLAUDE_CODE: "z" }, doc), { model: "y", altModel: "z" })
  assert.deepEqual(laneModels("opencode", { CONFORMANCE_MODEL_OPENCODE: "" }, doc), { model: "a/b", altModel: "a/c" })
  assert.throws(() => laneModels("nope", {}, doc), /no model for lane nope/)
  const real = loadModelLists()
  for (const lane of ["opencode", "claude-code", "mastracode", "mastra-agent"]) {
    const m = laneModels(lane, {}, real)
    assert.ok(m.model && m.model !== m.altModel, lane)
  }
  // The OpenRouter lanes are paid and tool-capable, never a `:free` variant
  // (rate limited upstream, which turns the gate red at random).
  for (const lane of ["mastracode", "mastra-agent"]) {
    const { model, altModel } = laneModels(lane, {}, real)
    assert.match(model, /^openrouter\/qwen\//, `${lane} primary: ${model}`)
    assert.match(altModel, /^openrouter\//, `${lane} alt: ${altModel}`)
    for (const id of [model, altModel]) {
      assert.doesNotMatch(id, /:free$/, `${lane}: ${id}`)
    }
  }
  const { model, altModel } = laneModels("opencode", {}, real)
  for (const id of [model, altModel]) {
    assert.match(id, /^opencode\/(?:big-pickle|[\w.-]+-free)$/)
  }
  const overrides = { CONFORMANCE_MODEL_OPENCODE: "opencode-go/primary", CONFORMANCE_ALT_MODEL_OPENCODE: "opencode-go/alternate" }
  assert.deepEqual(laneModels("opencode", overrides, real), { model: "opencode-go/primary", altModel: "opencode-go/alternate" })
  assert.deepEqual(zeroCostClause(real), { kind: "tag", value: "price:zero" })
})

test("first-party lanes choose the configured credential and vendor cloud only runs the relay handshake", async () => {
  const env = {
    CLAUDE_CODE_OAUTH_TOKEN: "test-oauth",
    OPENROUTER_API_KEY: "test-key",
    CONFORMANCE_MODEL_MASTRA_AGENT: "openrouter/qwen/qwen4-35b-a3b",
  }
  const sdk = await buildLane("claude-sdk", env)
  assert.deepEqual(sdk.auth, { mode: "subscription", token: env.CLAUDE_CODE_OAUTH_TOKEN })
  const mastra = await buildLane("mastra-agent", env)
  assert.equal(mastra.model, env.CONFORMANCE_MODEL_MASTRA_AGENT)
  assert.deepEqual(mastra.passthrough, ["OPENROUTER_API_KEY"])
  for (const model of ["opencode-go/qwen", "openrouter/anthropic/claude"]) {
    await assert.rejects(buildLane("mastra-agent", { ...env, CONFORMANCE_MODEL_MASTRA_AGENT: model }), /non-Claude OpenRouter/)
  }
  const cloud = await buildLane("claude-code-cloud", env)
  assert.equal(cloud.relayHandshake, true)
  assert.match(cloud.skip, /interactive claude.ai login/)
})

test("live Claude Code Cloud uses the fixture checkout and the runner login", async () => {
  const cloudCheckout = "/fixtures/cloud-conformance"
  const lane = await buildLane("claude-code-cloud", { CLAUDE_CODE_OAUTH_TOKEN: "sdk-only" }, { cloudCheckout })
  assert.deepEqual(lane, { adapter: "claude-code-cloud", cloudCheckout })
})

test("box handshake uses the installed adapter entry point and preserves external commands", () => {
  const sdk = { bin: "node", bin_args: ["/checkout/adapters/claude-sdk/dist/cli.mjs", "acp"] }
  assert.deepEqual(handshakeArgv(boxHandshakeHandle(sdk, "claude-sdk", "/checkout")), [
    "node", "/opt/agentproto-pr/node_modules/@agentproto/adapter-claude-sdk/dist/cli.mjs", "acp",
  ])
  const cli = { bin: "npx", bin_args: ["-y", "@agentclientprotocol/claude-agent-acp@1.2.3"] }
  assert.deepEqual(boxHandshakeHandle(cli, "claude-code", "/checkout"), cli)
})

test("C21: only a possible lost race is retried, a quota hit never is", () => {
  assert.equal(interruptRetryable("completed", ""), true)
  assert.equal(interruptRetryable("error", "OpenCode service failure"), true)
  assert.equal(interruptRetryable("error", "Free usage limit reached. Connect a provider"), false)
  assert.equal(interruptRetryable("timeout", ""), false)
})
