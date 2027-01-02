import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

import { parseCredentialLadder, resolveCredentialRungs } from "../.github/actions/agentproto-run/credential-rotation.mjs"
import { PROVIDERS, billedReviewModels, isFreeModel, ladderOf, resolveLanes } from "./review-lanes.mjs"

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), "utf8")
const config = () => JSON.parse(read(".github/agentic-review.json"))
const WORKFLOWS = [".github/workflows/ci.yml", ".github/workflows/agentic-review-manual.yml"]

test("the shipped list is free only and starts with deepseek on the WS001 key", () => {
  const { lanes } = resolveLanes({ config: config() })
  assert.deepEqual(lanes[0], { model: "opencode/deepseek-v4.1-flash-free", keyName: "OPENCODE_API_KEY_WS001" })
  assert.ok(lanes.every(l => isFreeModel(l.model)))
})

test("the review presets and placement of the config name no billed model", () => {
  assert.deepEqual(billedReviewModels(config()), [])
  const bad = config()
  bad.agentPresets["opencode-deepseek-free"].reviewerTurnRetry = { fallback: [{ model: "opencode-go/deepseek-v4.1-flash" }] }
  assert.match(billedReviewModels(bad)[0], /opencode-go\/deepseek-v4\.1-flash/)
  const override = config()
  override.commands.review.reviewerModel = "opencode/deepseek-v4.1-flash"
  assert.match(billedReviewModels(override)[0], /commands\.review\.reviewerModel/)
  assert.throws(() => resolveLanes({ variable: "opencode/big-pickle@OPENCODE_API_KEY_WS02" }), /cannot fund/)
})

test("a billed harness on a verb or a review preset is refused, whatever the model says", () => {
  for (const verb of ["review", "fix"]) {
    for (const [key, value] of [["reviewerAdapter", "claude-sdk"], ["cloud", "anthropic"]]) {
      const bad = config()
      bad.commands[verb][key] = value
      assert.deepEqual(billedReviewModels(bad), [`commands.${verb}.${key} = ${value}`])
    }
  }
  const preset = config()
  delete preset.agentPresets["opencode-deepseek-free"].reviewerAdapter
  assert.match(billedReviewModels(preset)[0], /agentPresets\.opencode-deepseek-free\.reviewerAdapter = claude-sdk/)
  const cloud = config()
  cloud.agentActions.review.presets.push("claude-cloud")
  assert.match(billedReviewModels(cloud).join(), /agentPresets\.claude-cloud\.reviewerAdapter/)
})

test("every secret name an entry may use is passed to each review step", () => {
  const names = Object.values(PROVIDERS).flatMap(re => {
    const [, base, suffixes] = /^\^([A-Z_]+)\(([A-Z0-9_|]+)\)\?\$$/.exec(re.source)
    return [base, ...suffixes.split("|").map(s => base + s)]
  })
  for (const path of WORKFLOWS) {
    for (const name of names) assert.ok(read(path).includes(`${name}: \${{ secrets.${name} }}`), `${path}: ${name}`)
  }
})

test("review and auto-fix steps name no billed model and no Claude credential", () => {
  for (const path of WORKFLOWS) {
    const text = read(path)
    assert.doesNotMatch(text, /opencode-go\/(?!iceman-contributor-free)[a-z]/, path)
    assert.doesNotMatch(text, /CLAUDE_CODE_OAUTH_TOKEN_FALLBACK/, path)
    for (const { keyName } of resolveLanes({ config: config() }).lanes) {
      assert.ok(text.includes(`${keyName}: \${{ secrets.${keyName} }}`), `${path}: ${keyName}`)
    }
  }
  const ci = read(".github/workflows/ci.yml")
  const reviewer = ci.slice(ci.indexOf("\n  pr-review:"), ci.indexOf("\n  review-gate:"))
  assert.doesNotMatch(reviewer, /secrets\.CLAUDE_|claude-cloud-ci/)
})

test("the variable wins, and a billed or malformed entry is refused by name", () => {
  const got = resolveLanes({ variable: "opencode/big-pickle@OPENCODE_API_KEY", config: config() })
  assert.equal(got.lanes.length, 1)
  assert.throws(() => resolveLanes({ variable: "opencode-go/deepseek-v4.1-flash@OPENCODE_GO_API_KEY", config: config() }), /not a free model/)
  assert.throws(() => resolveLanes({ variable: "mistral/x-free@MISTRAL_API_KEY", config: config() }), /unknown provider/)
  assert.throws(() => resolveLanes({ variable: "deepseek", config: config() }), /"deepseek" is not well formed/)
})

test("pinned rungs keep their own model in list order", () => {
  const lanes = [
    { model: "opencode/deepseek-v4.1-flash-free", keyName: "A" },
    { model: "opencode/big-pickle", keyName: "B" },
  ]
  const { rungs } = resolveCredentialRungs({
    ladder: parseCredentialLadder(ladderOf(lanes)), env: { A: "a", B: "b" }, laneModel: lanes[0].model, pinned: true,
  })
  assert.deepEqual(rungs.map(r => r.model), [lanes[0].model, lanes[1].model])
})

test("a billed target a preset only inherits from the top level is refused", () => {
  const PAID_ZEN = "opencode/deepseek-v4.1-flash"
  const inherited = () => {
    const c = config()
    for (const name of c.agentActions.review.presets) delete c.agentPresets[name].reviewerTurnRetry
    return c
  }
  for (const key of ["rotate", "fallback"]) {
    const bad = inherited()
    bad.reviewerTurnRetry = { on: ["usage-limit"], [key]: [{ model: PAID_ZEN }] }
    assert.match(billedReviewModels(bad).join(), new RegExp(`reviewerTurnRetry\\.${key}\\[0\\]\\.model = ${PAID_ZEN}`), key)
  }
  const harness = inherited()
  harness.reviewerTurnRetry = { rotate: [{ adapter: "claude-sdk" }] }
  assert.match(billedReviewModels(harness).join(), /adapter = claude-sdk/)
  const cloud = config()
  cloud.cloud = "anthropic"
  assert.match(billedReviewModels(cloud).join(), /\.cloud = anthropic/)
})

test("the presets the CI lane runs are checked even when the config no longer names them", () => {
  const ci = readFileSync(".github/workflows/ci.yml", "utf8")
  const names = /AGENT_REVIEW_PRESETS: (\S+)/.exec(ci)[1].split(",")
  const bad = config()
  bad.agentActions.review.presets = []
  for (const name of names) {
    delete bad.agentPresets[name].reviewerAdapter
    delete bad.agentPresets[name].reviewerModel
  }
  bad.reviewerAdapter = "claude-sdk"
  for (const name of names) {
    assert.ok(billedReviewModels(bad).includes(`agentPresets.${name}.reviewerAdapter = claude-sdk`), name)
  }
})
