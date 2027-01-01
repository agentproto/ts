#!/usr/bin/env node
/**
 * Model and key of the automatic review and auto-fix lanes: ONE ordered list, free models only.
 *
 * The list is the repository variable AGENT_REVIEW_LANES, else `reviewLanes.list` of
 * `.github/agentic-review.json` on the base branch. Entries `<provider>/<model>@<SECRET_NAME>`,
 * separated by spaces, commas or new lines. A billed model is refused: these lanes never pay.
 * A pull request cannot change the list for itself: it cannot set a variable, and the file is
 * read from the base branch.
 *
 * CLI (reads AGENT_REVIEW_LANES and BASE_CONFIG, the base branch's config file as text):
 * writes `ladder` (credential-ladder of the agentproto-run action) and `model` (first entry)
 * to GITHUB_OUTPUT, and fails on an invalid entry or on a billed model in the review presets.
 */
import { appendFileSync, readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const LANES_VARIABLE = "AGENT_REVIEW_LANES"

export const PROVIDERS = {
  // Only the secrets the workflows pass to the steps: anything else would resolve to no rung.
  opencode: /^OPENCODE_API_KEY(_HODL|_WS001|_WS03)?$/,
  "opencode-go": /^OPENCODE_GO_API_KEY(_HODL|_WS01)?$/,
}

export const isFreeModel = model => /-free$/.test(model) || /\/big-pickle$/.test(model)

export function parseLanes(spec, source = LANES_VARIABLE) {
  const items = (Array.isArray(spec) ? spec : String(spec ?? "").split(/[\s,]+/)).filter(s => s !== "")
  if (items.length === 0) throw new Error(`${source}: the list is empty`)
  return items.map(item => {
    const fail = why => {
      throw new Error(`${source}: entry "${item}" ${why}. Format: <provider>/<model>@<SECRET_NAME>`)
    }
    const m = /^([a-z0-9-]+)\/([A-Za-z0-9._-]+)@([A-Z][A-Z0-9_]*)$/.exec(String(item))
    if (!m) fail("is not well formed")
    const [, provider, id, keyName] = m
    const model = `${provider}/${id}`
    if (!PROVIDERS[provider]) fail(`names an unknown provider (known: ${Object.keys(PROVIDERS).join(", ")})`)
    if (!PROVIDERS[provider].test(keyName)) fail(`names a secret that cannot fund ${provider} models`)
    if (!isFreeModel(model)) fail("is not a free model (an id ending in -free, or big-pickle)")
    return { model, keyName }
  })
}

/** The variable wins when set; an invalid one is an error, never a silent fall back. */
export function resolveLanes({ variable = "", config = {} } = {}) {
  if (String(variable).trim()) return { source: `variable ${LANES_VARIABLE}`, lanes: parseLanes(variable) }
  return { source: ".github/agentic-review.json", lanes: parseLanes(config?.reviewLanes?.list, "reviewLanes.list") }
}

/** A Go rung also exports its key as OPENCODE_GO_API_KEY, the Go provider's variable. */
export const ladderOf = lanes =>
  lanes.map(l => `${l.keyName} ${l.model}${l.model.startsWith("opencode-go/") ? " OPENCODE_GO_API_KEY" : ""}`).join("\n")

/** Everything in the config file that would make a review lane pay: a billed model id (presets
 *  of the `review` action, their turn-retry targets, the sandbox placement rungs and every
 *  per-command `reviewerModel` override, which wins over the rung's model), or a harness other
 *  than OpenCode (a preset or a per-command `reviewerAdapter`/`cloud` override bills a Claude or
 *  vendor account whatever the model says). */
export function billedReviewModels(config) {
  const found = []
  const walk = (value, path) => {
    if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`))
    else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if ((k === "model" || k === "reviewerModel") && typeof v === "string" && !isFreeModel(v)) found.push(`${path}.${k} = ${v}`)
        else walk(v, `${path}.${k}`)
      }
    }
  }
  for (const name of config?.agentActions?.review?.presets ?? []) walk(config.agentPresets?.[name], `agentPresets.${name}`)
  walk(config?.reviewerPlacement, "reviewerPlacement")
  walk(config?.commands, "commands")

  const harness = (layer, path) => {
    if (layer.reviewerAdapter !== undefined && layer.reviewerAdapter !== "opencode") {
      found.push(`${path}.reviewerAdapter = ${layer.reviewerAdapter}`)
    }
    if (layer.cloud !== undefined) found.push(`${path}.cloud = ${layer.cloud}`)
  }
  // A preset that names no harness inherits the top-level one, so check what it resolves to.
  for (const name of config?.agentActions?.review?.presets ?? []) {
    const preset = config.agentPresets?.[name]
    harness({ reviewerAdapter: config.reviewerAdapter, ...preset }, `agentPresets.${name}`)
  }
  for (const [verb, command] of Object.entries(config?.commands ?? {})) harness(command ?? {}, `commands.${verb}`)
  return found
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
