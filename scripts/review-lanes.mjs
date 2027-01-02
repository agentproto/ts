#!/usr/bin/env node
/**
 * Model and key of the automatic review and auto-fix lanes: ONE ordered list, free models only.
 *
 * The list is the repository variable AGENT_REVIEW_LANES, else `reviewLanes.list` of
 * `.github/agentic-review.json` on the base branch. Entries `<provider>/<model>@<SECRET_NAME>`,
 * or `opencode/<model>@no-key` for a lane that runs without a credential, separated by spaces,
 * commas or new lines. A secret name is never read as keyless, even when the secret is empty. A billed model is refused: these lanes never pay.
 * A pull request cannot change the list for itself: it cannot set a variable, and the file is
 * read from the base branch.
 *
 * CLI (reads AGENT_REVIEW_LANES and BASE_CONFIG, the base branch's config file as text):
 * writes `ladder` (credential-ladder of the agentproto-run action) and `model` (first entry)
 * to GITHUB_OUTPUT, and fails on an invalid entry or on a billed model in the review presets.
 */
import { appendFileSync, readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { NO_KEY } from "../.github/actions/agentproto-run/credential-rotation.mjs"

export const LANES_VARIABLE = "AGENT_REVIEW_LANES"

export const PROVIDERS = {
  // Only the secrets the workflows pass to the steps: anything else would resolve to no rung.
  opencode: /^OPENCODE_API_KEY(_HODL|_WS001|_WS03)?$/,
  "opencode-go": /^OPENCODE_GO_API_KEY(_HODL|_WS01)?$/,
}

/** OpenCode serves its free Zen models without a key; a Go model always needs one. */
const KEYLESS_PROVIDER = "opencode"

/** A Go provider that is rate limited answers nothing (OpenCode retries silently): cut it early.
 *  Reviews that worked had made 7 tool calls or more after 30 s. */
const GO_FIRST_REPLY_SECONDS = 60

/** The presets the CI review lane runs (ci.yml, `AGENT_REVIEW_PRESETS`): checked whatever
 *  the config lists. */
export const CI_REVIEW_PRESETS = ["opencode-deepseek-free", "opencode-step5-free"]

export const isFreeModel = model => /-free$/.test(model) || /\/big-pickle$/.test(model)

export function parseLanes(spec, source = LANES_VARIABLE) {
  const items = (Array.isArray(spec) ? spec : String(spec ?? "").split(/[\s,]+/)).filter(s => s !== "")
  if (items.length === 0) throw new Error(`${source}: the list is empty`)
  return items.map(item => {
    const fail = why => {
      throw new Error(`${source}: entry "${item}" ${why}. Format: <provider>/<model>@<SECRET_NAME | ${NO_KEY}>`)
    }
    const m = /^([a-z0-9-]+)\/([A-Za-z0-9._-]+)@(no-key|[A-Z][A-Z0-9_]*)$/.exec(String(item))
    if (!m) fail("is not well formed")
    const [, provider, id, keyName] = m
    const model = `${provider}/${id}`
    if (!PROVIDERS[provider]) fail(`names an unknown provider (known: ${Object.keys(PROVIDERS).join(", ")})`)
    if (keyName === NO_KEY) {
      if (provider !== KEYLESS_PROVIDER) fail(`needs a secret: ${provider} models do not run without a key`)
    } else if (!PROVIDERS[provider].test(keyName)) fail(`names a secret that cannot fund ${provider} models`)
    if (!isFreeModel(model)) fail("is not a free model (an id ending in -free, or big-pickle)")
    return { model, keyName }
  })
}

/** The variable wins when set; an invalid one is an error, never a silent fall back. */
export function resolveLanes({ variable = "", config = {} } = {}) {
  if (String(variable).trim()) return { source: `variable ${LANES_VARIABLE}`, lanes: parseLanes(variable) }
  return { source: ".github/agentic-review.json", lanes: parseLanes(config?.reviewLanes?.list, "reviewLanes.list") }
}

/** A Go rung also exports its key as OPENCODE_GO_API_KEY, the Go provider's variable, and is cut
 *  early when the provider answers nothing. */
export const ladderOf = lanes =>
  lanes
    .map(l => `${l.keyName} ${l.model}${l.model.startsWith("opencode-go/") ? ` first-reply=${GO_FIRST_REPLY_SECONDS}s OPENCODE_GO_API_KEY` : ""}`)
    .join("\n")

/** Everything in the config file that would make a review lane pay. Each review preset (and
 *  every other OpenCode preset) is checked as it RESOLVES: `{...config, ...preset}`, then each
 *  `commands.<verb>` on top, so a key a preset does not set is read where it is inherited from.
 *  Refused: a billed model id (reviewer model, retry rotation and fallback targets, placement
 *  rungs) and a harness other than OpenCode (`reviewerAdapter`, `adapter`, `cloud`). */
export function billedReviewModels(config) {
  const found = new Set()
  const paid = (value, path) => {
    if (typeof value === "string" && !isFreeModel(value)) found.add(`${path} = ${value}`)
  }
  const harness = (layer, path) => {
    for (const key of ["reviewerAdapter", "adapter"]) {
      if (layer?.[key] !== undefined && layer[key] !== "opencode") found.add(`${path}.${key} = ${layer[key]}`)
    }
    if (layer?.cloud !== undefined) found.add(`${path}.cloud = ${layer.cloud}`)
  }
  const walk = (value, path) => {
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`))
    else if (value && typeof value === "object") {
      harness(value, path)
      for (const [k, v] of Object.entries(value)) {
        if (k === "model" || k === "reviewerModel") paid(v, `${path}.${k}`)
        walk(v, `${path}.${k}`)
      }
    }
  }
  const check = (layer, path) => {
    harness(layer, path)
    paid(layer.reviewerModel, `${path}.reviewerModel`)
    for (const m of layer.reviewerFallbackModels ?? []) paid(m, `${path}.reviewerFallbackModels`)
    walk(layer.reviewerTurnRetry, `${path}.reviewerTurnRetry`)
    walk(layer.reviewerPlacement, `${path}.reviewerPlacement`)
  }
  const presets = config?.agentPresets ?? {}
  const names = new Set([
    ...CI_REVIEW_PRESETS,
    ...(config?.agentActions?.review?.presets ?? []),
    ...Object.keys(presets).filter(name => presets[name]?.reviewerAdapter === "opencode"),
  ])
  for (const name of names) {
    const merged = { ...config, ...presets[name] }
    check(merged, `agentPresets.${name}`)
  }
  // A per-verb override wins over whatever the preset resolved to.
  for (const [verb, command] of Object.entries(config?.commands ?? {})) check(command ?? {}, `commands.${verb}`)
  return [...found]
}

function main() {
  const head = JSON.parse(readFileSync(".github/agentic-review.json", "utf8"))
  const billed = billedReviewModels(head)
  if (billed.length) throw new Error(`.github/agentic-review.json: billed model or harness in a review lane: ${billed.join("; ")}`)
  let base = {}
  try {
    base = JSON.parse(process.env.BASE_CONFIG || "{}")
  } catch {
    throw new Error("BASE_CONFIG is not valid JSON")
  }
  // Only a base branch that predates the list falls back to the checkout's file (still free only).
  if (!base.reviewLanes) console.log("::warning::the base branch has no reviewLanes: reading the list of this checkout")
  const { source, lanes } = resolveLanes({ variable: process.env.AGENT_REVIEW_LANES, config: base.reviewLanes ? base : head })
  console.log(`review lanes from ${source}: ${lanes.map(l => `${l.model}@${l.keyName}`).join(" ")}`)
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `model=${lanes[0].model}\nladder<<__LANES__\n${ladderOf(lanes)}\n__LANES__\n`)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main()
  } catch (err) {
    console.error(`::error::${err.message}`)
    process.exit(1)
  }
}
