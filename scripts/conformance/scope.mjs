/**
 * Which pull requests the harness conformance gate runs on.
 *
 * The gate is meant to be a REQUIRED check, so its workflow has no
 * workflow-level `paths` filter (a required check that never starts stays
 * pending forever). Instead the workflow's first job calls `planScope`: out of
 * scope, the `gate` job reports success with a "not in scope" summary; in
 * scope, it runs the matrix for the lanes below.
 *
 * In scope:
 *   - a harness version moved (the pin planner from #3057 reports the
 *     adapter as bumped);
 *   - a lane adapter's own package changed (adapters/<lane>/...);
 *   - integration code every lane goes through: the ACP client, the harness
 *     runtime, the sandbox providers, the runtime session and turn code the
 *     suite exercises, the suite itself and this workflow;
 *   - the `conformance` label is on the PR, or the run is a manual dispatch.
 * Tests and Markdown never put a PR in scope by themselves.
 *
 * Usage (workflow): node scripts/conformance/scope.mjs --changed <file>
 *   --bumped a,b --labels x,y  -> JSON { inScope, adapters, reason }
 */

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const FIRST_PARTY_ACP_LANES = ["claude-code-cloud", "claude-sdk", "mastra-agent"]
export const LANES = ["claude-code", "opencode", "mastracode", ...FIRST_PARTY_ACP_LANES]
export const SCOPE_LABEL = "conformance"

/** Files that never put a PR in scope on their own. */
const IGNORED = [/\.md$/, /(^|\/)__tests__\//, /\.test\.[cm]?[jt]sx?$/, /(^|\/)test\//]

/** Shared integration code: a change here runs every lane. */
export const SHARED_SCOPE = [
  /^packages\/acp\//,
  /^packages\/harness\//,
  /^packages\/sandbox[^/]*\//,
  /^packages\/runtime\/src\/sessions\/(sessions|capabilities|credentials|registry-agent-host)\.ts$/,
  /^packages\/runtime\/src\/lifecycle\/(restart-core|end-reason|outcome|turn-retry|turn-retry-eligibility|turn-retry-policy|turn-task-context)\.ts$/,
  /^packages\/runtime\/src\/spawn\//,
  /^packages\/runtime\/src\/(agent-tools|model-wire|model-apply-mismatch)\.ts$/,
  /^packages\/runtime\/src\/accounts\/(usage|spawn-auth-intent)\.ts$/,
  /^packages\/runtime\/src\/sandbox\/(?!device-bridge\.ts$|mcp-app\.ts$)[^/]*\.ts$/,
  /^packages\/runtime\/src\/sandbox\/providers\//,
  /^scripts\/conformance\//,
  /^scripts\/(adapter-pin-smoke|check-adapter-pins|bump-adapter-pins)\.mjs$/,
  /^\.github\/workflows\/harness-conformance\.yml$/,
]

/**
 * Pure. `changed`: files changed against the base. `bumped`: adapters the pin
 * planner reports. `labels`: the PR's labels. `manual`: a workflow_dispatch
 * (its own adapter list wins, see the workflow).
 */
export function planScope({ changed = [], bumped = [], labels = [], manual = false }) {
  if (manual) return { inScope: true, adapters: LANES, reason: "manual dispatch" }
  if (labels.includes(SCOPE_LABEL)) return { inScope: true, adapters: LANES, reason: `label "${SCOPE_LABEL}"` }
  const relevant = changed.filter((f) => f && !IGNORED.some((re) => re.test(f)))
  const shared = relevant.find((f) => SHARED_SCOPE.some((re) => re.test(f)))
  if (shared) return { inScope: true, adapters: LANES, reason: `integration code changed (${shared})` }
  const lanes = LANES.filter((a) => bumped.includes(a) || relevant.some((f) => f.startsWith(`adapters/${a}/`)))
  if (lanes.length > 0) {
    const why = lanes.map((a) => (bumped.includes(a) ? `${a} pin bumped` : `adapters/${a} changed`))
    return { inScope: true, adapters: lanes, reason: why.join(", ") }
  }
  return { inScope: false, adapters: [], reason: "no harness pin, lane adapter or harness integration code changed" }
}

const list = (v) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean)

const invoked = process.argv[1] ? resolve(process.argv[1]) : null
if (invoked === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  const flag = (name) => {
    const i = argv.indexOf(name)
    return i === -1 ? undefined : argv[i + 1]
  }
  const changedFile = flag("--changed")
  const changed = changedFile ? readFileSync(changedFile, "utf8").split("\n").filter(Boolean) : []
  const result = planScope({
    changed,
    bumped: list(flag("--bumped")),
    labels: list(flag("--labels")),
    manual: argv.includes("--manual"),
  })
  process.stdout.write(`${JSON.stringify(result)}\n`)
}
