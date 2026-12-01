import assert from "node:assert/strict"
import { test } from "node:test"
import {
  EXPECTED,
  PROMPT,
  RECIPES,
  diffPins,
  buildVerdict,
  evaluateReply,
  freeModelProbeArgs,
  pickFreeModel,
  planFromSources,
  smokeArgs,
  summarizeFailure,
  resolveRecipe,
} from "./adapter-pin-smoke.mjs"

const block = (id, input, output, status = "active") =>
  `${id}\n${JSON.stringify({ id: id.split("/")[1], status, capabilities: { output: { text: true } }, cost: { input, output, cache: { read: 0, write: 0 } } }, null, 2)}\n`

test("the prompt never contains the expected token", () => {
  assert.ok(!PROMPT.includes(EXPECTED))
  assert.ok(PROMPT.includes([...EXPECTED].reverse().join("")))
})

test("a reply is proven only when it contains the token", () => {
  assert.equal(evaluateReply("PONG").ok, true)
  assert.equal(evaluateReply("\nPONG\n").ok, true)
  assert.equal(evaluateReply("").ok, false)
  assert.equal(evaluateReply("   \n").ok, false)
  assert.equal(evaluateReply("GNOP").ok, false)
})

test("recipes without a credential skip loudly instead of passing", () => {
  const skipped = resolveRecipe("claude-code", {})
  assert.equal(skipped.action, "skip")
  assert.match(skipped.reason, /no credential/)
  assert.match(skipped.reason, /ANTHROPIC_API_KEY/)
  assert.equal(resolveRecipe("claude-code", { ANTHROPIC_API_KEY: "x" }).action, "run")
  assert.equal(resolveRecipe("gemini", { GOOGLE_API_KEY: "x" }).action, "run")
  assert.equal(resolveRecipe("codex", { ANTHROPIC_API_KEY: "x" }).action, "skip")
})

test("the free route needs no credential, unknown adapters have no recipe", () => {
  assert.deepEqual(resolveRecipe("opencode", {}), { action: "run", freeRoute: true })
  assert.equal(resolveRecipe("not-an-adapter", { ANTHROPIC_API_KEY: "x" }).action, "skip")
  assert.ok(RECIPES.opencode.freeRoute)
})

test("picks a zero-priced model from verbose model output, never a paid one", () => {
  const out = [
    block("prov/paid-a", 1, 2),
    block("prov/zeta-free", 0, 0),
    block("prov/alpha-free", 0, 0),
    block("prov/aaa-half", 0, 3),
    block("prov/old-free", 0, 0, "deprecated"),
  ].join("")
  assert.equal(pickFreeModel(out), "prov/alpha-free")
})

test("returns null when no model is free or the output is garbage", () => {
  assert.equal(pickFreeModel(block("prov/paid", 1, 1)), null)
  assert.equal(pickFreeModel(""), null)
  assert.equal(pickFreeModel("prov/x\n{ not json\n}\n"), null)
})

test("diffPins lists adapters whose pin changed or is new", () => {
  const base = [
    { adapter: "a", package: "pa", pinned: "1.0.0" },
    { adapter: "b", package: "pb", pinned: "2.0.0" },
    { adapter: "c", package: "pc", pinned: "3.0.0" },
  ]
  const head = [
    { adapter: "a", package: "pa", pinned: "1.1.0" },
    { adapter: "b", package: "pb", pinned: "2.0.0" },
    { adapter: "c", package: "pc", pinned: "3.0.1" },
    { adapter: "new", package: "pn", pinned: "1.0.0" },
  ]
  assert.deepEqual(diffPins(base, head), [
    { adapter: "a", changes: [{ package: "pa", from: "1.0.0", to: "1.1.0" }] },
    { adapter: "c", changes: [{ package: "pc", from: "3.0.0", to: "3.0.1" }] },
    { adapter: "new", changes: [{ package: "pn", from: null, to: "1.0.0" }] },
  ])
  assert.deepEqual(diffPins(head, head), [])
})

test("diffPins also plans a pin that is new on the head side", () => {
  assert.deepEqual(diffPins([], [{ adapter: "n", package: "pn", pinned: "1.0.0" }]), [
    { adapter: "n", changes: [{ package: "pn", from: null, to: "1.0.0" }] },
  ])
})

test("the verdict warns loudly when nothing was proven", () => {
  const skippedOnly = buildVerdict([{ adapter: "codex", status: "skipped", detail: "no credential" }])
  assert.match(skippedOnly.warning, /NOT proven/)
  assert.match(skippedOnly.text, /proven \(really exercised\): NONE/)
  assert.match(buildVerdict([]).warning, /nothing is proven/)
  const mixed = buildVerdict([
    { adapter: "opencode", status: "proven", detail: "" },
    { adapter: "codex", status: "skipped", detail: "no credential" },
  ])
  assert.equal(mixed.warning, null)
  assert.deepEqual(mixed.proven, ["opencode"])
  assert.match(mixed.text, /skipped \(NOT proven\): codex/)
})

test("planFromSources reads package.json pins on both sides, so only a real dep bump is planned", () => {
  const index = 'bin: "in-process",\nversion_check: { cmd: "npm view @mastra/core version", range: ">=1.60.0 <2" },'
  const pkg = (core, memory) => JSON.stringify({ dependencies: { "@mastra/core": core, "@mastra/memory": memory } })
  const base = { "ctl/src/index.ts": index, "ctl/package.json": pkg("1.66.0", "1.30.0"), "same/src/index.ts": index, "same/package.json": pkg("1.66.0", "1.30.0") }
  const head = { ...base, "ctl/package.json": pkg("1.86.0", "1.30.0") }
  const reader = (files) => (adapter, file) => files[`${adapter}/${file}`] ?? null
  assert.deepEqual(planFromSources(["ctl", "same"], reader(head), reader(base)), [
    { adapter: "ctl", changes: [{ package: "@mastra/core", from: "1.66.0", to: "1.86.0" }] },
  ])
})

test("a failed run names its error even when the child stderr dump fills the tail", () => {
  const out = [
    "agentproto: Error: claude-agent-acp exited before the first turn (code 1)",
    "    at start (file:///x/harness.mjs:1:1)",
    "\u001b[2m── child stderr ──",
    ...Array.from({ length: 30 }, (_, i) => `[session/create] phase=p${i}`),
  ].join("\n")
  const summary = summarizeFailure(out)
  assert.match(summary.error, /claude-agent-acp exited before the first turn/)
  assert.ok(summary.tail.split("\n").length <= 40)
  assert.equal(summarizeFailure("").error, null)
  // a line merely mentioning "error" inside a timestamped log is still caught, ANSI stripped
  assert.match(summarizeFailure("\u001b[31m[error] Model x has been deprecated.\u001b[0m\nok").error, /deprecated/)
})

test("mastracode is smoked on an explicit Anthropic model, never the CLI's own default", () => {
  assert.deepEqual(smokeArgs("mastracode", RECIPES.mastracode, null).slice(-2)[0], "--model")
  assert.match(smokeArgs("mastracode", RECIPES.mastracode, null).at(-1), /^anthropic\//)
  assert.match(smokeArgs("mastracode-inprocess", RECIPES["mastracode-inprocess"], null).at(-1), /^anthropic\//)
  // a discovered free model wins for the free route
  assert.deepEqual(smokeArgs("opencode", RECIPES.opencode, "opencode/x").slice(-2), ["--model", "opencode/x"])
  assert.ok(!smokeArgs("claude-code", RECIPES["claude-code"], null).includes("--model"))
})

test("opencode free-model discovery probes the PINNED opencode with a refreshed catalog", () => {
  const source = 'bin: "npx",\nbin_args: ["-y", "opencode-ai@1.19.6", "acp"],\nversion_check: { cmd: "opencode --version", range: "=1.19.6" },'
  assert.deepEqual(freeModelProbeArgs(source), ["-y", "opencode-ai@1.19.6", "models", "opencode", "--refresh", "--verbose"])
  // an unpinned adapter is refused: the probe must list what the run will use
  assert.throws(() => freeModelProbeArgs('bin: "npx",\nbin_args: ["-y", "opencode-ai", "acp"],'), /not pinned/)
})
