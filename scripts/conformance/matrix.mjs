#!/usr/bin/env node
/**
 * Splits a conformance run into parallel jobs. Contract: ./contract.mjs.
 *
 * Every adapter lane already owns its box and its sessions, and the runner runs
 * the scenarios of one lane serially (they share sessions and order). Lanes
 * therefore finish together, and the run lasts as long as its slowest lane.
 * This planner turns each adapter into one job, and moves the scenarios that
 * share nothing with the rest of their lane (they start their own sessions)
 * into a second job with its own box, so they overlap with the lane's chain.
 *
 * Output (GITHUB_OUTPUT format): `matrix={"include":[{key,name,adapter,scenarios,bumped}]}`.
 *
 *   node scripts/conformance/matrix.mjs --adapters opencode,claude-code,mastracode \
 *     [--bumped opencode] [--scenarios C10,C11]
 */
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { SCENARIOS } from "./contract.mjs"
import { FIRST_PARTY_ACP_LANES } from "./scope.mjs"

/**
 * Scenarios that run in their own box per adapter. Only worth it where the
 * scenario is long next to the rest of the lane (C25 writes files under four
 * postures, about 100 s on the opencode lane) and starts its own sessions.
 * Splitting a short lane only adds a box boot, so other adapters are not listed.
 */
export const OWN_JOB = Object.freeze({ opencode: ["C25"] })

const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : [])
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")

/**
 * The jobs of a run. `scenarios` empty = the default tiers (T0, T1, T2), like
 * the runner. The adapter's first job carries `bumped` (a bumped adapter must
 * pass at least one scenario; the split-off job alone could not say so).
 * Pure.
 */
export function planMatrix({ adapters, scenarios = [], bumped = [] }) {
  const all = scenarios.length > 0 ? scenarios : SCENARIOS.filter((s) => ["T0", "T1", "T2"].includes(s.tier)).map((s) => s.id)
  const include = []
  for (const adapter of adapters) {
    const own = (OWN_JOB[adapter] ?? []).filter((id) => all.includes(id))
    // These lanes cover the ACP server lifecycle. External harness installation
    // and broader harness behavior have separate conformance lanes.
    const selected = !scenarios.length && FIRST_PARTY_ACP_LANES.includes(adapter)
      ? ["C02", "C11", "C20"]
      : all
    const core = selected.filter((id) => !own.includes(id))
    const groups = [core, own].filter((g) => g.length > 0)
    // Run order inside a job stays the runner's (it sorts by RUN_ORDER itself).
    groups.forEach((ids, i) => {
      const label = i === 0 ? adapter : `${adapter} ${ids.join("+")}`
      include.push({
        key: slug(i === 0 ? adapter : `${adapter}-${ids.join("-")}`),
        name: label,
        adapter,
        scenarios: ids.join(","),
        bumped: i === 0 && bumped.includes(adapter) ? adapter : "",
      })
    })
  }
  return { include }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const flag = (n) => {
    const i = argv.indexOf(n)
    return i === -1 ? "" : argv[i + 1]
  }
  const matrix = planMatrix({ adapters: list(flag("--adapters")), scenarios: list(flag("--scenarios")), bumped: list(flag("--bumped")) })
  console.log(`matrix=${JSON.stringify(matrix)}`)
}
