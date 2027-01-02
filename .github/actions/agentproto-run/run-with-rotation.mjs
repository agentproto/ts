#!/usr/bin/env node
// Entry of the agentproto-run action's "Boot daemon and drive workflow" step.
//
// Without a `credential-ladder` input this runs driver.mjs once, exactly as the
// step did before. With one, it runs the driver once per usable rung (see
// credential-rotation.mjs for the grammar) and stops at the first run that
// succeeds. It moves to the next rung only when the failed run:
//
//   · was cut for showing no progress (a silent model), or names a quota or
//     credit exhaustion, an expired key, or an empty turn in its error texts (the driver writes them to DRIVER_RESULT_FILE: run/step
//     errors, each session's last turn error, and the adapter's `[error]`
//     lines), and not a refused key (`Invalid credential`, 401), and
//   · completed no workflow step and delivered nothing (no review, PR or
//     comment in its artifact ledger), so a second run can never post a
//     duplicate. Before any move, whatever the reason, the PR's reviews are
//     read too: a host-side review leaves neither.
//
// Each attempt boots its own daemon (the key lives in the daemon env and in
// `~/.agentproto/config.json`), on its own port, with the time left of the
// action's `timeout-minutes`. Only env names and models are logged, never a
// key. A failed attempt also logs the provider's own error when it gave one.
//
// A `no-key` rung runs with no credential at all. A rung whose secret is unset or
// empty is an error annotation and is skipped: it never runs as a keyless one.
//
// Each attempt is also journalled (model, key name, outcome, duration) in the
// job's step summary and in the `lanes` output, which the review footer quotes.

import { spawn } from "node:child_process"
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  agentConfigForRung,
  exhaustedRecord,
  failureCause,
  parseCredentialLadder,
  resolveCredentialRungs,
  reviewPostedSince,
  rotationDecision,
  withoutCredentials,
  workflowInputForRung,
} from "./credential-rotation.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const DRIVER = process.env.AGENTPROTO_RUN_DRIVER || join(HERE, "driver.mjs")
const log = line => console.log(`credential rotation: ${line}`)

let child
const forward = signal => () => {
  if (child && child.exitCode === null) child.kill(signal)
  else process.exit(signal === "SIGINT" ? 130 : 143)
}
process.on("SIGINT", forward("SIGINT"))
process.on("SIGTERM", forward("SIGTERM"))

function runDriver(env) {
  return new Promise(resolvePromise => {
    child = spawn(process.execPath, [DRIVER], { env, stdio: "inherit" })
    child.on("exit", (code, signal) => resolvePromise(code ?? (signal ? 1 : 0)))
    child.on("error", err => {
      console.error(`credential rotation: could not start the driver: ${err.message}`)
      resolvePromise(1)
    })
  })
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

function writeOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT
  if (file) appendFileSync(file, `${name}=${value}\n`, "utf8")
}

function journalEntry(rung, code, result, ms) {
  let outcome = "done"
  if (code !== 0) {
    const reason = result ? rotationDecision(result).reason : "no result"
    outcome = reason === "other" ? "failed" : reason
  }
  const seconds = Math.round(ms / 1000)
  return `${rung.model}@${rung.keyEnv}: ${outcome}, ${Math.floor(seconds / 60)}m${seconds % 60}s`
}

function appendSummary(line) {
  const file = process.env.GITHUB_STEP_SUMMARY
  if (!file) return
  try {
    appendFileSync(file, `${line}\n`, "utf8")
  } catch {
    // the journal is cosmetic: never fail a lane over it
  }
}

/** False when this run is not about a PR: nothing could be posted twice. A PR
 *  run that cannot ask GitHub answers true, like an API failure does. */
async function postedSince(since) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: api } = process.env
  let pr, headSha
  try {
    ;({ prNumber: pr, headSha } = JSON.parse(process.env.WORKFLOW_INPUT ?? "{}"))
  } catch {
    return false
  }
  if (!pr) return false
  if (!repo || !token) {
    log("warning: GITHUB_REPOSITORY or GITHUB_TOKEN is missing, the PR's reviews cannot be read")
    return true
  }
  return reviewPostedSince({ api, repo, pr, token, since, headSha })
}

async function main() {
  const spec = process.env.CREDENTIAL_LADDER ?? ""
  if (!spec.trim()) return runDriver(process.env)

  const ladder = parseCredentialLadder(spec)
  const scratch = process.env.RUNNER_TEMP || tmpdir()
  const exhaustedFile = join(scratch, "agentproto-run-exhausted-credentials.json")
  const prior = readJson(exhaustedFile)
  const exhausted = Array.isArray(prior) ? prior.filter(e => typeof e === "string") : []
  const allowedMetered = (process.env.AGENT_ALLOWED_METERED_MODELS ?? "").split(/[\s,]+/).filter(Boolean)
  const workflowInput = process.env.WORKFLOW_INPUT ?? "{}"
  let laneModel = (process.env.LANE_MODEL ?? "").trim()
  if (!laneModel) {
    try {
      const m = JSON.parse(workflowInput)?.reviewConfig?.reviewerModel
      if (typeof m === "string") laneModel = m.trim()
    } catch {
      // no lane model: only rungs that name their own model can run
    }
  }

  const pinned = process.env.CREDENTIAL_LADDER_PINNED === "true"
  const { rungs, skipped, missing } = resolveCredentialRungs({ ladder, env: process.env, laneModel, allowedMetered, exhausted, pinned })
  for (const line of skipped) log(`skipping ${line}`)
  const journal = []
  // A pinned list names each secret on purpose, so an empty one is a mistake to see.
  for (const { keyEnv, model } of pinned ? missing : []) {
    console.log(`::error title=Review lane without its secret::${keyEnv} is not set or is empty: ${model} was not tried with it`)
    journal.push(`${model}@${keyEnv}: secret not set`)
    appendSummary(`- review lane ${journal.at(-1)}`)
  }
  if (journal.length > 0) writeOutput("lanes", journal.join("; "))
  if (rungs.length === 0) {
    const detail = skipped.length > 0 ? skipped.map(s => `- ${s}`).join("\n") : "- (no ladder rung was parsed)"
    log(`no usable rung; refusing a blind run:\n${detail}`)
    return 1
  }
  log(`ladder: ${rungs.map(r => `${r.keyEnv} (${r.model})`).join(" -> ")}`)

  const adapter = process.env.ADAPTER ?? ""
  const cwd = resolve(process.env.RUN_CWD || process.cwd())
  const configPath = join(homedir(), ".agentproto", "config.json")
  // Each rung starts from this one: a keyless rung drops the auth the next one needs.
  const config = readJson(configPath)
  const basePort = Number(process.env.PORT ?? "18790")
  const budgetMs = Number(process.env.TIMEOUT_MINUTES ?? "360") * 60_000
  const deadline = Date.now() + budgetMs
  const ladderEnvNames = new Set(ladder.map(e => e.keyEnv))

  let code = 1
  for (let i = 0; i < rungs.length; i++) {
    const rung = rungs[i]
    const key = process.env[rung.keyEnv]
    const env = rung.keyless ? withoutCredentials(process.env) : { ...process.env }
    for (const name of ladderEnvNames) delete env[name]
    if (!rung.keyless) env.PROVIDER_KEY = key
    if (rung.firstReplySeconds) env.FIRST_REPLY_TIMEOUT_SECONDS = String(rung.firstReplySeconds)
    for (const name of rung.exportAs) env[name] = key
    env.WORKFLOW_INPUT = workflowInputForRung(workflowInput, rung.model, { pinned, keyless: rung.keyless })
    env.PORT = String(basePort + i)
    const remainingMin = Math.max(1, Math.floor((deadline - Date.now()) / 60_000))
    env.TIMEOUT_MINUTES = String(remainingMin)
    const resultFile = join(scratch, `agentproto-run-result-${process.pid}-${i}.json`)
    env.DRIVER_RESULT_FILE = resultFile

    if (config) writeFileSync(configPath, JSON.stringify(agentConfigForRung(config, adapter, rung, key), null, 2))
    // A previous attempt's daemon left its runtime.json (port + bearer); the
    // next driver must not read it before its own daemon rewrites it.
    if (i > 0) rmSync(join(cwd, ".agentproto", "runtime.json"), { force: true })

    log(`attempt ${i + 1}/${rungs.length}: ${rung.keyEnv} with ${rung.model}`)
    writeOutput("credential", rung.keyEnv)
    writeOutput("model", rung.model)
    const startedAt = Date.now()
    code = await runDriver(env)
    const result = readJson(resultFile)
    // Written after every attempt, so a job killed later still shows the past ones.
    journal.push(journalEntry(rung, code, result, Date.now() - startedAt))
    writeOutput("lanes", journal.join("; "))
    appendSummary(`- review lane ${journal.at(-1)}`)
    if (code === 0) return 0

    if (!result) {
      log(`${rung.keyEnv}: the driver left no result, not rotating`)
      return code
    }
    if (result.artifacts > 0 || result.stepsDone > 0) {
      log(
        `${rung.keyEnv}: the failed run already completed ${result.stepsDone ?? 0} step(s) and delivered ` +
          `${result.artifacts ?? 0} artifact(s); a second run could repeat them, not rotating`,
      )
      return code
    }
    const cause = failureCause(result)
    log(`${rung.keyEnv}: ${cause ? `provider error: ${cause}` : "the provider gave no error"}`)
    if (cause) appendSummary(`  - provider error: ${cause.replace(/[<>`|[\]]/g, " ")}`)
    const decision = rotationDecision(result)
    if (!decision.rotate) {
      log(
        decision.reason === "key-refused"
          ? `${rung.keyEnv}: the key was refused, not rotating (fix or remove this secret)`
          : `${rung.keyEnv}: the failure names no silent lane, quota, credit, expiry or empty turn, not rotating`,
      )
      return code
    }
    const failureClass = decision.reason
    if (await postedSince(startedAt)) {
      log(`${rung.keyEnv}: a review is on the PR since this attempt began (or GitHub did not answer), not rotating`)
      return code
    }
    exhausted.push(exhaustedRecord(rung, failureClass))
    try {
      writeFileSync(exhaustedFile, JSON.stringify(exhausted))
    } catch {
      // best effort: a later lane of the job may retry this key
    }
    const next = rungs[i + 1]
    if (!next) {
      log(`${rung.keyEnv} answered ${failureClass} on ${rung.model}; no rung left`)
      return code
    }
    if (deadline - Date.now() < 120_000) {
      log(`${rung.keyEnv} answered ${failureClass}; less than 2 minutes left, not rotating`)
      return code
    }
    log(`${rung.keyEnv} answered ${failureClass} on ${rung.model}; moving to ${next.keyEnv} with ${next.model}`)
  }
  return code
}

let exitCode = 1
try {
  exitCode = await main()
} catch (err) {
  console.error(`credential rotation: ${err instanceof Error ? err.message : String(err)}`)
  exitCode = 1
}
process.exit(exitCode)
