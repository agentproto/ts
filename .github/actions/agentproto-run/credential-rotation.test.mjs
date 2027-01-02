// Credential rotation of the agentproto-run action: the pure helpers, the
// run-with-rotation.mjs loop (driven against a fake driver), and the wiring
// that makes the reviewer lanes use it.

import { resolveLanes } from "../../../scripts/review-lanes.mjs"
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  classifyCredentialFailure,
  errorLinesFromText,
  exhaustedRecord,
  failureCause,
  firstReplyWatch,
  hasReplied,
  parseCredentialLadder,
  resolveCredentialRungs,
  reviewConfigForRung,
  reviewPostedSince,
} from "./credential-rotation.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, "..", "..", "..")
const GO_FLASH = "opencode-go/deepseek-v4.1-flash"
const ZEN_FREE = "opencode/deepseek-v4.1-flash-free"

// Verbatim from the 2026-11-13 runs (ts 43453818189, studio 43451672064).
const FREE_CAP =
  "Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go"

test("classifyCredentialFailure: quota and credit exhaustion rotate, other failures do not", () => {
  assert.equal(classifyCredentialFailure([FREE_CAP]), "usage-limit")
  assert.equal(classifyCredentialFailure(["AI_APICallError: Go usage limit exceeded"]), "usage-limit")
  assert.equal(classifyCredentialFailure(["You've hit your weekly limit · resets Mon"]), "usage-limit")
  assert.equal(classifyCredentialFailure(["429 You exceeded your current quota, please check your plan"]), "usage-limit")
  assert.equal(classifyCredentialFailure(["Insufficient balance on this account"]), "credit-exhausted")
  assert.equal(classifyCredentialFailure(["Your credit balance is too low to access the API"]), "credit-exhausted")
  assert.equal(classifyCredentialFailure(["status: 402 Payment Required"]), "credit-exhausted")
  // A usage cap anywhere wins over a credit line.
  assert.equal(classifyCredentialFailure(["insufficient credits", FREE_CAP]), "usage-limit")
  for (const notOurs of [
    "session sess_ed091a23 produced an empty turn, no assistant output or tool call (commonly an auth failure or an invalid model id)",
    "Invalid credential",
    "401 Unauthorized",
    "429 Too Many Requests: rate limit, retry after 30s",
    "503 upstream overloaded",
    "maximum context length exceeded",
  ]) {
    assert.equal(classifyCredentialFailure([notOurs]), undefined, notOurs)
  }
  assert.equal(classifyCredentialFailure([]), undefined)
  assert.equal(classifyCredentialFailure(undefined), undefined)
})

test("errorLinesFromText: adapter [error] lines, ANSI stripped, prompt sections skipped", () => {
  const agentOutput = [
    "── opencode agent session sess_32c657eb (cwd /home/user) ──",
    `\x1b[31m[error] ${FREE_CAP}\x1b[0m`,
    "\x1b[2m  timestamp=… level=ERROR message=\"stream error\"\x1b[0m",
  ].join("\n")
  assert.deepEqual(errorLinesFromText(agentOutput), [FREE_CAP])

  const exported = [
    "### 🧑 User",
    "Your previous review (for reference):",
    "### Documentation (blocking)",
    "[error] usage limit reached (quoted by a prior review, not a provider error)",
    "### ⚙️ System",
    `[error] ${FREE_CAP}`,
  ].join("\n")
  assert.deepEqual(errorLinesFromText(exported), [FREE_CAP])
})

const LADDER = `
# Zen keys fund the opencode route, Go keys fall back to Go flash
ZEN_A opencode
ZEN_B opencode
GO_A ${GO_FLASH} OPENCODE_GO_API_KEY
GO_B ${GO_FLASH} OPENCODE_GO_API_KEY
`

test("parseCredentialLadder: env name, route or model, export names", () => {
  assert.deepEqual(parseCredentialLadder(LADDER), [
    { keyEnv: "ZEN_A", route: "opencode", exportAs: [] },
    { keyEnv: "ZEN_B", route: "opencode", exportAs: [] },
    { keyEnv: "GO_A", route: "opencode-go", model: GO_FLASH, exportAs: ["OPENCODE_GO_API_KEY"] },
    { keyEnv: "GO_B", route: "opencode-go", model: GO_FLASH, exportAs: ["OPENCODE_GO_API_KEY"] },
  ])
  assert.throws(() => parseCredentialLadder("not-an-env opencode"), /not an env var name/)
  assert.throws(() => parseCredentialLadder("ZEN_A"), /names no route or model/)
})

test("resolveCredentialRungs: unset and duplicate keys, route mismatch, metered guard, exhausted pairs", () => {
  const ladder = parseCredentialLadder(LADDER)
  const env = { ZEN_A: "k1", ZEN_B: "k1", GO_A: "", GO_B: "k3" }
  const allowed = [GO_FLASH]

  const zenLane = resolveCredentialRungs({ ladder, env, laneModel: ZEN_FREE, allowedMetered: allowed })
  assert.deepEqual(
    zenLane.rungs.map(r => [r.keyEnv, r.model]),
    [
      ["ZEN_A", ZEN_FREE],
      ["GO_B", GO_FLASH],
    ],
  )
  assert.deepEqual(zenLane.skipped, [`ZEN_B holds the same key as ZEN_A for ${ZEN_FREE}`, "GO_A is not set"])

  // A Go lane model (the AGENT_REVIEW_MODEL override): a Zen key cannot fund
  // it, so the Zen rungs are skipped instead of running it on a Zen key.
  const goLane = resolveCredentialRungs({ ladder, env, laneModel: "opencode-go/glm-5.3", allowedMetered: allowed })
  assert.deepEqual(goLane.rungs.map(r => [r.keyEnv, r.model]), [["GO_B", "opencode-go/glm-5.3"]])

  // A metered fallback model that the owner did not allowlist is never used.
  const unlisted = resolveCredentialRungs({ ladder, env, laneModel: ZEN_FREE, allowedMetered: [] })
  assert.deepEqual(unlisted.rungs.map(r => r.keyEnv), ["ZEN_A"])
  assert.match(unlisted.skipped.join("\n"), /GO_B: opencode-go\/deepseek-v4.1-flash is metered and not listed/)

  // An earlier lane of the job already found ZEN_A capped on this model.
  const later = resolveCredentialRungs({
    ladder,
    env,
    laneModel: ZEN_FREE,
    allowedMetered: allowed,
    exhausted: [`ZEN_A ${ZEN_FREE}`],
  })
  assert.deepEqual(later.rungs.map(r => r.keyEnv), ["GO_B"])
})

test("reviewConfigForRung: the rung model reaches reviewerModel, per-verb models and rotate targets", () => {
  const config = {
    model: ZEN_FREE,
    reviewerModel: ZEN_FREE,
    commands: { fix: { reviewerModel: ZEN_FREE, skills: ["x"] }, review: { skills: ["y"] } },
    reviewerTurnRetry: {
      on: ["usage-limit"],
      rotate: [{ model: "opencode/mimo-v2.6-flash-free" }],
      fallback: [{ model: GO_FLASH }],
    },
  }
  const go = reviewConfigForRung(config, GO_FLASH)
  assert.equal(go.reviewerModel, GO_FLASH)
  assert.equal(go.model, GO_FLASH)
  assert.equal(go.commands.fix.reviewerModel, GO_FLASH)
  assert.deepEqual(go.commands.review, { skills: ["y"] })
  assert.equal(go.reviewerTurnRetry.rotate, undefined)
  assert.deepEqual(go.reviewerTurnRetry.fallback, [{ model: GO_FLASH }])
  // Same route: per-verb overrides and rotate targets are kept.
  const zen = reviewConfigForRung(config, "opencode/mimo-v2.6-flash-free")
  assert.equal(zen.commands.fix.reviewerModel, ZEN_FREE)
  assert.deepEqual(zen.reviewerTurnRetry.rotate, [{ model: "opencode/mimo-v2.6-flash-free" }])
})

test("reviewConfigForRung pinned: the rung's model is the only one the config can reach", () => {
  const paid = "opencode/deepseek-v4.1-flash"
  const layer = {
    reviewerModel: paid,
    reviewerAdapter: "claude-sdk",
    cloud: "anthropic",
    reviewerFallbackModels: [paid],
    reviewerTurnRetry: { on: ["usage-limit"], maxRetries: 6, rotate: [{ model: paid }], rotateOn: ["usage-limit"], fallback: [{ model: paid }] },
    reviewerPlacement: { ladder: [{ sandbox: { provider: "e2b" }, model: paid, turnRetry: { fallback: [{ model: paid }] } }] },
  }
  const out = reviewConfigForRung({ ...layer, commands: { review: layer, fix: { skills: ["x"] } } }, ZEN_FREE, { pinned: true })
  assert.equal(JSON.stringify(out).includes(`"${paid}"`), false)
  assert.equal(JSON.stringify(out).includes("claude"), false)
  assert.equal(JSON.stringify(out).includes("anthropic"), false)
  assert.equal(out.commands.review.reviewerModel, ZEN_FREE)
  assert.deepEqual(out.reviewerTurnRetry, { on: ["usage-limit"], maxRetries: 6 })
  assert.deepEqual(out.commands.fix, { skills: ["x"] })
})

test("reviewConfigForRung pinned: an omitted harness is OpenCode, not the paid default", () => {
  assert.equal(reviewConfigForRung({ commands: {} }, ZEN_FREE, { pinned: true }).reviewerAdapter, "opencode")
})

// ── run-with-rotation.mjs against a fake driver ─────────────────────────────

const FAKE_DRIVER = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
const key = process.env.PROVIDER_KEY ?? "no-key"
const config = JSON.parse(readFileSync(join(homedir(), ".agentproto", "config.json"), "utf8"))
appendFileSync(process.env.FAKE_LOG, JSON.stringify({
  key,
  goKey: process.env.OPENCODE_GO_API_KEY ?? null,
  configKey: config.defaults.adapters.opencode.auth?.apiKey ?? null,
  configModel: config.defaults.adapters.opencode.options?.model ?? null,
  model: JSON.parse(process.env.WORKFLOW_INPUT).reviewConfig.reviewerModel,
  fixModel: JSON.parse(process.env.WORKFLOW_INPUT).reviewConfig.commands?.fix?.reviewerModel ?? null,
  port: process.env.PORT,
  credentials: Object.keys(process.env).filter(n => /KEY|AUTH_TOKEN|OAUTH/.test(n) && process.env[n]),
  passthrough: JSON.parse(process.env.WORKFLOW_INPUT).reviewConfig.reviewerSandboxEnv ?? null,
  firstReply: process.env.FIRST_REPLY_TIMEOUT_SECONDS ?? null,
  ladderNamesVisible: ["ZEN_A", "ZEN_B", "GO_A"].filter(n => n in process.env),
}) + "\\n")
const plans = JSON.parse(process.env.FAKE_PLAN)
const plan = plans[key + " " + JSON.parse(process.env.WORKFLOW_INPUT).reviewConfig.reviewerModel] ?? plans[key] ?? { exit: 1, errorTexts: ["unplanned key"] }
if (process.env.DRIVER_RESULT_FILE) writeFileSync(process.env.DRIVER_RESULT_FILE, JSON.stringify({ exitCode: plan.exit, status: plan.exit ? "failed" : "done", artifacts: plan.artifacts ?? 0, stepsDone: plan.stepsDone ?? 0, errorTexts: plan.errorTexts ?? [], idleExpired: plan.idleExpired }))
process.exit(plan.exit)
`

/** Replaces `fetch` in the spawned processes: the PR's reviews are `FAKE_REVIEWS`. */
const FAKE_GITHUB =
  "data:text/javascript," +
  encodeURIComponent(
    "globalThis.fetch = async () => ({ ok: true, json: async () => JSON.parse(process.env.FAKE_REVIEWS) })",
  )

function runRotation({ ladder, plan, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "credential-rotation-"))
  const home = join(dir, "home")
  mkdirSync(join(home, ".agentproto"), { recursive: true })
  writeFileSync(
    join(home, ".agentproto", "config.json"),
    JSON.stringify({ defaults: { adapters: { opencode: { auth: { mode: "api-key", apiKey: "action-input-key" } } } } }),
  )
  const driver = join(dir, "fake-driver.mjs")
  writeFileSync(driver, FAKE_DRIVER)
  const log = join(dir, "attempts.jsonl")
  writeFileSync(log, "")
  const res = spawnSync(process.execPath, [join(HERE, "run-with-rotation.mjs")], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: home,
      RUNNER_TEMP: dir,
      RUN_CWD: dir,
      AGENTPROTO_RUN_DRIVER: driver,
      FAKE_LOG: log,
      GITHUB_OUTPUT: join(dir, "output"),
      GITHUB_TOKEN: "t",
      GITHUB_REPOSITORY: "o/r",
      NODE_OPTIONS: `--import=${FAKE_GITHUB}`,
      FAKE_REVIEWS: "[]",
      FAKE_PLAN: JSON.stringify(plan),
      ADAPTER: "opencode",
      PROVIDER_KEY_ENV: "OPENCODE_API_KEY",
      PROVIDER_KEY: "action-input-key",
      PORT: "18790",
      TIMEOUT_MINUTES: "50",
      LANE_MODEL: ZEN_FREE,
      AGENT_ALLOWED_METERED_MODELS: GO_FLASH,
      CREDENTIAL_LADDER: ladder,
      WORKFLOW_INPUT: JSON.stringify({
        prNumber: 1,
        reviewConfig: { reviewerModel: ZEN_FREE, commands: { fix: { reviewerModel: ZEN_FREE } } },
      }),
      ZEN_A: "zen-a",
      ZEN_B: "zen-b",
      GO_A: "go-a",
      ...env,
    },
  })
  const attempts = readFileSync(log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map(line => JSON.parse(line))
  const outputFile = join(dir, "output")
  const output = existsSync(outputFile) ? readFileSync(outputFile, "utf8") : ""
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, attempts, output }
}

const ROTATION_LADDER = `ZEN_A opencode\nZEN_B opencode\nGO_A ${GO_FLASH} OPENCODE_GO_API_KEY\n`
const capped = { exit: 1, errorTexts: ["session sess_1 produced an empty turn", FREE_CAP] }

test("run-with-rotation: a capped key moves to the next key, then to Go flash on a Go key", () => {
  const { status, stdout, attempts } = runRotation({
    ladder: ROTATION_LADDER,
    plan: { "zen-a": capped, "zen-b": capped, "go-a": { exit: 0 } },
  })
  assert.equal(status, 0, stdout)
  assert.deepEqual(
    attempts.map(a => [a.key, a.model]),
    [
      ["zen-a", ZEN_FREE],
      ["zen-b", ZEN_FREE],
      ["go-a", GO_FLASH],
    ],
  )
  const go = attempts[2]
  assert.equal(go.configKey, "go-a", "the host adapter auth follows the rung")
  assert.equal(go.configModel, GO_FLASH)
  assert.equal(go.fixModel, GO_FLASH, "the fixer moves to the Go route with the key")
  assert.equal(go.goKey, "go-a", "the Go provider variable carries the rung's Go key")
  assert.equal(attempts[0].goKey, null)
  assert.deepEqual(new Set(attempts.map(a => a.port)).size, 3, "each attempt boots its own daemon port")
  for (const a of attempts) assert.deepEqual(a.ladderNamesVisible, [], "only the active key reaches the driver")
  assert.match(stdout, /ZEN_A answered usage-limit on opencode\/deepseek-v4.1-flash-free; moving to ZEN_B/)
  assert.match(stdout, /ZEN_B answered usage-limit .*; moving to GO_A with opencode-go\/deepseek-v4.1-flash/)
  for (const secret of ["zen-a", "zen-b", "go-a"]) assert.doesNotMatch(stdout, new RegExp(`\\b${secret}\\b`))
})

test("run-with-rotation: a Go lane model (AGENT_REVIEW_MODEL) reaches the workflow and skips the Zen keys", () => {
  // 2026-11-13: the override printed "Reviewer model overridden" but the
  // session ran the config's free Zen model on the Go key (an empty turn).
  const { status, attempts } = runRotation({
    ladder: ROTATION_LADDER,
    plan: { "go-a": { exit: 0 } },
    env: { LANE_MODEL: GO_FLASH },
  })
  assert.equal(status, 0)
  assert.deepEqual(attempts.map(a => [a.key, a.model, a.fixModel]), [["go-a", GO_FLASH, GO_FLASH]])
})

// agentproto/ts#2710 run 43462039563: the second Zen key ended in an empty turn
// with no `[error]` line, and the lane stopped there instead of reaching Go.
const EMPTY_TURN =
  "session sess_0b3aa664 produced an empty turn, no assistant output or tool call (commonly an auth failure or an invalid model id)"

test("run-with-rotation: an empty turn moves to the next rung, logged as its own reason", () => {
  const { status, attempts, stdout } = runRotation({
    ladder: ROTATION_LADDER,
    plan: { "zen-a": capped, "zen-b": { exit: 1, errorTexts: [EMPTY_TURN] }, "go-a": { exit: 0 } },
  })
  assert.equal(status, 0, stdout)
  assert.deepEqual(attempts.map(a => [a.key, a.model]), [
    ["zen-a", ZEN_FREE],
    ["zen-b", ZEN_FREE],
    ["go-a", GO_FLASH],
  ])
  assert.match(stdout, /ZEN_B answered empty-turn on opencode\/deepseek-v4.1-flash-free; moving to GO_A/)
})

test("run-with-rotation: an expired key moves to the next rung", () => {
  // Same run, mimo lane: `[error] This API key has expired. Create a new API key ...`
  const { status, attempts, stdout } = runRotation({
    ladder: ROTATION_LADDER,
    plan: {
      "zen-a": {
        exit: 1,
        errorTexts: [EMPTY_TURN, "This API key has expired. Create a new API key in OpenCode Console"],
      },
      "zen-b": { exit: 0 },
    },
  })
  assert.equal(status, 0, stdout)
  assert.deepEqual(attempts.map(a => a.key), ["zen-a", "zen-b"])
  assert.match(stdout, /ZEN_A answered key-expired/)
})

test("run-with-rotation: a refused key is the one failure that does not rotate", () => {
  for (const refused of ["Invalid credential", "401 Unauthorized", "status: 401"]) {
    const { status, attempts, stdout } = runRotation({
      ladder: ROTATION_LADDER,
      plan: { "zen-a": { exit: 1, errorTexts: [EMPTY_TURN, refused] }, "zen-b": { exit: 0 } },
    })
    assert.equal(status, 1, refused)
    assert.deepEqual(attempts.map(a => a.key), ["zen-a"], refused)
    assert.match(stdout, /ZEN_A: the key was refused, not rotating/, refused)
  }
})

test("run-with-rotation: an empty turn after a completed step does not rotate", () => {
  const { status, attempts } = runRotation({
    ladder: ROTATION_LADDER,
    plan: { "zen-a": { exit: 1, errorTexts: [EMPTY_TURN], stepsDone: 1 }, "zen-b": { exit: 0 } },
  })
  assert.equal(status, 1)
  assert.deepEqual(attempts.map(a => a.key), ["zen-a"])
})

test("run-with-rotation: a failure that names no rotation reason does not rotate", () => {
  const { status, attempts, stdout } = runRotation({
    ladder: ROTATION_LADDER,
    plan: { "zen-a": { exit: 1, errorTexts: ["workflow_status failed: run not found"] }, "zen-b": { exit: 0 } },
  })
  assert.equal(status, 1)
  assert.deepEqual(attempts.map(a => a.key), ["zen-a"])
  assert.match(stdout, /ZEN_A: the failure names no silent lane, quota, credit, expiry or empty turn, not rotating/)
})

test("run-with-rotation: a run that already completed a step or delivered is never re-run", () => {
  for (const progress of [{ stepsDone: 1 }, { artifacts: 1 }]) {
    const { status, attempts } = runRotation({
      ladder: ROTATION_LADDER,
      plan: { "zen-a": { ...capped, ...progress }, "zen-b": { exit: 0 } },
    })
    assert.equal(status, 1)
    assert.deepEqual(attempts.map(a => a.key), ["zen-a"], JSON.stringify(progress))
  }
})

test("run-with-rotation: every rung capped ends failed after the last rung", () => {
  const { status, attempts, stdout } = runRotation({
    ladder: ROTATION_LADDER,
    plan: { "zen-a": capped, "zen-b": capped, "go-a": { exit: 1, errorTexts: ["Go usage limit exceeded"] } },
  })
  assert.equal(status, 1)
  assert.deepEqual(attempts.map(a => a.key), ["zen-a", "zen-b", "go-a"])
  assert.match(stdout, /GO_A answered usage-limit on opencode-go\/deepseek-v4.1-flash; no rung left/)
})

test("run-with-rotation: a silent lane moves to the next one and both are journalled", () => {
  const { status, attempts, stdout, output } = runRotation({
    ladder: ROTATION_LADDER,
    plan: { "zen-a": { exit: 1, errorTexts: [], idleExpired: true }, "zen-b": { exit: 0 } },
  })
  assert.equal(status, 0, stdout)
  assert.deepEqual(attempts.map(a => a.key), ["zen-a", "zen-b"])
  assert.match(stdout, /ZEN_A answered silent on opencode\/deepseek-v4.1-flash-free; moving to ZEN_B/)
  assert.match(
    output.trim().split("\n").filter(l => l.startsWith("lanes=")).at(-1),
    /@ZEN_A: silent, 0m\d+s; .*@ZEN_B: done, 0m\d+s$/,
  )
})

const ROTATING_FAILURES = {
  "usage-limit": { exit: 1, errorTexts: [FREE_CAP] },
  "credit-exhausted": { exit: 1, errorTexts: ["insufficient balance"] },
  "key-expired": { exit: 1, errorTexts: ["This API key has expired."] },
  silent: { exit: 1, errorTexts: [], idleExpired: true },
  "empty-turn": { exit: 1, errorTexts: ["session x produced an empty turn"] },
}

for (const [reason, failure] of Object.entries(ROTATING_FAILURES)) {
  test(`run-with-rotation: ${reason} moves on only while no review is on the PR`, () => {
    const plan = { "zen-a": failure, "zen-b": { exit: 0 } }
    const moved = runRotation({ ladder: ROTATION_LADDER, plan })
    assert.match(moved.stdout, new RegExp(`ZEN_A answered ${reason} .*moving to ZEN_B`))
    assert.deepEqual(moved.attempts.map(a => a.key), ["zen-a", "zen-b"])

    const reviews = JSON.stringify([{ user: { type: "Bot" }, submitted_at: new Date(Date.now() + 60_000).toISOString() }])
    const held = runRotation({ ladder: ROTATION_LADDER, plan, env: { FAKE_REVIEWS: reviews } })
    assert.equal(held.status, 1, held.stdout)
    assert.deepEqual(held.attempts.map(a => a.key), ["zen-a"])
    assert.match(held.stdout, /a review is on the PR since this attempt began/)
  })
}

test("run-with-rotation: a PR run that cannot read the reviews does not move on", () => {
  const { attempts, stdout } = runRotation({
    ladder: ROTATION_LADDER,
    plan: { "zen-a": ROTATING_FAILURES["usage-limit"] },
    env: { GITHUB_TOKEN: "" },
  })
  assert.deepEqual(attempts.map(a => a.key), ["zen-a"])
  assert.match(stdout, /GITHUB_TOKEN is missing/)
})

test("reviewPostedSince: only a bot review from this attempt counts, and a doubt counts", async () => {
  const since = Date.parse("2027-01-01T10:00:00Z")
  const answer = (reviews, ok = true) => async () => ({ ok, json: async () => reviews })
  const bot = at => ({ user: { type: "Bot" }, submitted_at: at })
  const ask = fetchImpl => reviewPostedSince({ repo: "o/r", pr: 1, token: "t", since, fetchImpl })
  assert.equal(await ask(answer([bot("2027-01-01T10:02:00Z")])), true)
  assert.equal(await ask(answer([bot("2027-01-01T09:00:00Z"), { user: { type: "User" }, submitted_at: "2027-01-01T10:02:00Z" }])), false)
  assert.equal(await ask(answer([], false)), true)
  assert.equal(await ask(async () => { throw new Error("offline") }), true)
})

test("the lane journal reaches the review footer", () => {
  assert.match(read(".github/actions/agentproto-run/action.yml"), /value: \$\{\{ steps\.run\.outputs\.lanes \}\}/)
  const ci = read(".github/workflows/ci.yml")
  assert.match(ci, /lane__journal: \$\{\{ steps\.reviewer-agentproto\.outputs\.lanes \}\}/)
  assert.match(ci, /LANE_JOURNAL: \$\{\{ needs\.pr-review\.outputs\.lane__journal \}\}/)
  assert.match(read("scripts/stamp-review-footer.mjs"), /lanes: \$\{env\("LANE_JOURNAL"\)\}/)
})

test("run-with-rotation: without a ladder the driver runs once with the action's key", () => {
  const { status, attempts } = runRotation({
    ladder: "",
    plan: { "action-input-key": { exit: 0 } },
  })
  assert.equal(status, 0)
  assert.deepEqual(attempts.map(a => [a.key, a.configKey]), [["action-input-key", "action-input-key"]])
})

test("usage-limit exhaustion is per key and model (same key may still be tried on another model)", () => {
  assert.equal(exhaustedRecord({ keyEnv: "GO_A", model: GO_FLASH }, "usage-limit"), `GO_A ${GO_FLASH}`)
  assert.equal(exhaustedRecord({ keyEnv: "GO_A", model: GO_FLASH }, "credit-exhausted"), "GO_A *")

  const ladder = parseCredentialLadder(
    `GO_A ${GO_FLASH} OPENCODE_GO_API_KEY\nGO_A opencode-go/iceman-contributor-free OPENCODE_GO_API_KEY\n`,
  )
  const r = resolveCredentialRungs({
    ladder,
    env: { GO_A: "k1" },
    laneModel: ZEN_FREE,
    allowedMetered: [GO_FLASH],
    exhausted: [`GO_A ${GO_FLASH}`],
  })
  assert.deepEqual(r.rungs.map(x => [x.keyEnv, x.model]), [["GO_A", "opencode-go/iceman-contributor-free"]])
  assert.match(
    r.skipped.join("\n"),
    /GO_A already reported an exhausted quota or credit for opencode-go\/deepseek-v4.1-flash in this job/,
  )
})

test("run-with-rotation: no usable rung stops at once and names each rung and its cause (no blind run)", () => {
  const { status, attempts, stdout } = runRotation({
    ladder: ROTATION_LADDER,
    plan: { "action-input-key": { exit: 0 } },
    env: { ZEN_A: "", ZEN_B: "", GO_A: "" },
  })
  assert.equal(status, 1, stdout)
  assert.deepEqual(attempts, [], "driver must not run")
  assert.match(stdout, /no usable rung; refusing a blind run/)
  assert.match(stdout, /ZEN_A is not set/)
  assert.match(stdout, /ZEN_B is not set/)
  assert.match(stdout, /GO_A is not set/)
})

// ── keyless rungs ───────────────────────────────────────────────────────────

const FLINT = "opencode/flint-v1.1-free"
const ICEMAN = "opencode-go/iceman-contributor-free"
const KEYLESS_LADDER = `ZEN_A ${ZEN_FREE}\nno-key ${ZEN_FREE}\nno-key ${FLINT}\nGO_A ${ICEMAN} first-reply=60s OPENCODE_GO_API_KEY\n`
const PINNED = {
  CREDENTIAL_LADDER_PINNED: "true",
  ANTHROPIC_API_KEY: "action-input-key",
  OPENCODE_API_KEY_HODL: "other-key",
  WORKFLOW_INPUT: JSON.stringify({
    prNumber: 1,
    reviewConfig: { reviewerModel: ZEN_FREE, reviewerSandboxEnv: ["OPENCODE_API_KEY", "GITHUB_TOKEN"] },
  }),
}
// Verbatim from run 53291785249.
const GO_ACTIVE = "Internal error: OpenCode Go is active. Switch to an OpenCode Go model to keep going."
const AFTER_CUT = "Internal error: OpenCode server is unavailable"

test("a declared keyless rung runs with no credential, and the next key gets its auth back", () => {
  const { status, stdout, attempts, output } = runRotation({
    ladder: KEYLESS_LADDER,
    plan: {
      "zen-a": { exit: 1, errorTexts: [EMPTY_TURN, GO_ACTIVE] },
      [`no-key ${ZEN_FREE}`]: capped,
      [`no-key ${FLINT}`]: capped,
      "go-a": { exit: 0 },
    },
    env: PINNED,
  })
  assert.equal(status, 0, stdout)
  assert.deepEqual(attempts.map(a => [a.key, a.model, a.configKey]), [
    ["zen-a", ZEN_FREE, "zen-a"],
    ["no-key", ZEN_FREE, null],
    ["no-key", FLINT, null],
    ["go-a", ICEMAN, "go-a"],
  ])
  for (const a of attempts.slice(1, 3)) {
    assert.deepEqual(a.credentials, [], "no credential reaches a keyless run")
    assert.deepEqual(a.passthrough, ["GITHUB_TOKEN"], "a box is not asked for a key that does not exist")
    assert.equal(a.firstReply, null)
  }
  assert.deepEqual(attempts[0].passthrough, ["OPENCODE_API_KEY", "GITHUB_TOKEN"])
  assert.equal(attempts[3].firstReply, "60")
  assert.match(output, /@no-key: usage-limit, /)
  assert.doesNotMatch(stdout, /::error/)
})

test("an expected secret that is empty or misspelt is an error, never a keyless run", () => {
  for (const [ladder, env, name] of [
    [`ZEN_A ${ZEN_FREE}\n`, { ZEN_A: "" }, "ZEN_A"],
    [`ZEN_A ${ZEN_FREE}\n`, { ZEN_A: "  " }, "ZEN_A"],
    [`ZEN_TYPO ${ZEN_FREE}\n`, {}, "ZEN_TYPO"],
  ]) {
    const { status, stdout, attempts, output } = runRotation({ ladder, plan: { "no-key": { exit: 0 } }, env: { ...PINNED, ...env } })
    assert.equal(status, 1, stdout)
    assert.deepEqual(attempts, [], "the driver must not run")
    assert.match(stdout, new RegExp(`^::error title=[^:]+::${name} is not set or is empty`, "m"))
    assert.match(output, new RegExp(`lanes=${ZEN_FREE}@${name}: secret not set`))
  }
  // Followed by a declared keyless rung: still reported, and that rung runs as itself.
  const next = runRotation({
    ladder: `ZEN_TYPO ${ZEN_FREE}\nno-key ${FLINT}\n`,
    plan: { "no-key": { exit: 0 } },
    env: PINNED,
  })
  assert.equal(next.status, 0, next.stdout)
  assert.deepEqual(next.attempts.map(a => a.model), [FLINT])
  assert.match(next.stdout, /^::error title=[^:]+::ZEN_TYPO is not set/m)
  assert.match(next.output.trim().split("\n").at(-1), /@ZEN_TYPO: secret not set; .*@no-key: done/)
})

test("a keyless rung needs a free model and exports nothing", () => {
  assert.throws(() => parseCredentialLadder("no-key opencode"), /needs a free model/)
  assert.throws(() => parseCredentialLadder(`no-key ${GO_FLASH}`), /needs a free model/)
  assert.throws(() => parseCredentialLadder(`no-key ${ZEN_FREE} OPENCODE_API_KEY`), /no key to export/)
})

test("the log names the provider's own error, not the one our cut caused", () => {
  const { stdout } = runRotation({
    ladder: KEYLESS_LADDER,
    plan: {
      "zen-a": { exit: 1, errorTexts: [EMPTY_TURN, GO_ACTIVE] },
      [`no-key ${ZEN_FREE}`]: { exit: 1, errorTexts: [EMPTY_TURN, AFTER_CUT], idleExpired: true },
      [`no-key ${FLINT}`]: { exit: 0 },
    },
    env: PINNED,
  })
  assert.match(stdout, /ZEN_A: provider error: Internal error: OpenCode Go is active/)
  assert.match(stdout, /ZEN_A answered usage-limit/)
  assert.match(stdout, /no-key: the provider gave no error/)
  assert.match(stdout, /no-key answered silent/)
  assert.equal(
    failureCause({ errorTexts: [EMPTY_TURN, "other", "Free usage limit reached.\nDetails: https://x.test/wrk_0123456789/go wrk_0123456789"] }),
    "Free usage limit reached. Details: <link> <redacted>",
  )
  assert.equal(failureCause({ errorTexts: [AFTER_CUT] }), AFTER_CUT, "kept when we did not cut the run")
})

test("a review stopped midway is a failure, whatever it had written", () => {
  for (const cut of [{ idleExpired: true }, { errorTexts: [FREE_CAP] }, { errorTexts: ["conclusion: approve"] }]) {
    const { status, output } = runRotation({
      ladder: `no-key ${ZEN_FREE}\n`,
      plan: { "no-key": { exit: 1, errorTexts: [], ...cut } },
      env: PINNED,
    })
    assert.equal(status, 1)
    assert.doesNotMatch(output, /: done/)
  }
})

test("hasReplied: a tool call, a token or a finished turn, in any session", () => {
  assert.equal(hasReplied(undefined), false)
  assert.equal(hasReplied({ a: { toolCallsThisTurn: 0, turnsCompleted: 0 } }), false)
  assert.equal(hasReplied({ a: {}, b: { toolCallsThisTurn: 1 } }), true)
  assert.equal(hasReplied({ a: { tokensOut: 5 } }), true)
})

test("firstReplyWatch: a slow box start is not a silent model", () => {
  const silent = { s: { toolCallsThisTurn: 0 } }
  const overdue = firstReplyWatch(60)
  assert.equal(overdue(undefined, 0), false)
  assert.equal(overdue(undefined, 300_000), false, "no session yet: the box is still starting")
  assert.equal(overdue(silent, 330_000), false, "the clock starts here")
  assert.equal(overdue(silent, 389_000), false)
  assert.equal(overdue(silent, 390_000), true)

  const working = firstReplyWatch(60)
  working(silent, 0)
  assert.equal(working({ s: { toolCallsThisTurn: 1 } }, 30_000), false)
  assert.equal(working(silent, 900_000), false, "a model that answered once is left to the idle timeout")
  assert.equal(firstReplyWatch(Infinity)(silent, 9e9), false, "off when unset")
})

// ── wiring ──────────────────────────────────────────────────────────────────

const read = rel => readFileSync(join(REPO, rel), "utf8")

/** The `with:`/`env:` text of the workflow step whose `id:` is `id`. */
const stepBlock = (yaml, id) => {
  const start = yaml.indexOf(`id: ${id}\n`)
  assert.notEqual(start, -1, `step ${id} not found`)
  const next = yaml.indexOf("\n      - name:", start)
  return yaml.slice(start, next === -1 ? undefined : next)
}

test("action.yml runs the driver through run-with-rotation.mjs with the ladder", () => {
  const action = read(".github/actions/agentproto-run/action.yml")
  assert.match(action, /run: node "\$\{\{ github\.action_path \}\}\/run-with-rotation\.mjs"/)
  assert.match(action, /CREDENTIAL_LADDER: \$\{\{ inputs\.credential-ladder \}\}/)
  assert.match(action, /LANE_MODEL: \$\{\{ inputs\.model \}\}/)
})

test("the review, auto-fix and manual steps run the free lane list, pinned, with its keys from secrets", () => {
  const ci = read(".github/workflows/ci.yml")
  const manual = read(".github/workflows/agentic-review-manual.yml")
  const { lanes } = resolveLanes({ config: JSON.parse(read(".github/agentic-review.json")) })
  for (const [yaml, id, from] of [[ci, "reviewer-agentproto", "mode"], [ci, "fixer-lane", "fixcfg"], [manual, "manual-review", "lanes"]]) {
    const block = stepBlock(yaml, id)
    assert.ok(block.includes(`credential-ladder: \${{ steps.${from}.outputs.ladder }}`), `${id}: ladder from the list`)
    assert.match(block, /CREDENTIAL_LADDER_PINNED: "true"/, `${id}: each rung runs its own model`)
    assert.doesNotMatch(block, /AGENT_ALLOWED_METERED_MODELS/, `${id}: no billed allow-list`)
    for (const { keyName } of lanes.filter(l => l.keyName !== "no-key")) {
      assert.ok(block.includes(`${keyName}: \${{ secrets.${keyName} }}`), `${id}: ${keyName} comes from a secret`)
    }
  }
})
