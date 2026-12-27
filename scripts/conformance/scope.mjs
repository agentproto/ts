/**
 * Which pull requests the harness conformance gate runs on.
 *
 * The gate is meant to be a REQUIRED check, so its workflow has no
 * workflow-level `paths` filter (a required check that never starts stays
 * pending forever). Instead the workflow's first job calls `planScope`: out of
 * scope, the `gate` job reports success with a "not in scope" summary; in
 * scope, it runs the matrix for the lanes below.
 *
 * A DRAFT pull request is out of scope: a draft cannot merge, so every box
 * booted for one tests a head nobody keeps. The workflow does not even start
 * the `gate` job on a draft, so the check reports "skipped" — never a green
 * that reads as if it had tested the head. Marking the PR ready fires
 * `ready_for_review`, which re-plans and runs the matrix once, on the head
 * that can actually merge.
 *
 * In scope:
 *   - a harness version moved (the pin planner from #3057 reports the
 *     adapter as bumped);
 *   - a lane adapter's own package changed (adapters/<lane>/...);
 *   - integration code every lane goes through: the ACP client, the harness
 *     runtime, the sandbox providers, the runtime session and turn code the
 *     suite exercises, the suite itself and this workflow;
 *   - the `conformance` label is on the PR (drafts included — it is the
 *     explicit override), or the run is a manual dispatch.
 * Tests and Markdown never put a PR in scope by themselves.
 *
 * Out of scope whatever the tree says:
 *   - a draft PR, unless the `conformance` label is on it.
 *
 * A `labeled` event never decides anything on its own. The workflow does not
 * trigger on `labeled` any more, and `planScope` refuses to narrow the plan
 * for one even if that trigger comes back: every run on a head posts the same
 * `gate` check and the concurrency group cancels the run it replaces, so
 * answering "not in scope" for an added label would cancel the in-scope run
 * and then leave a green `gate` on a head whose matrix never ran — masking an
 * earlier failure too. The tree decides; adding an unrelated label may only
 * stop the `conformance` label from widening the plan, never narrow it.
 *
 * Usage (workflow): node scripts/conformance/scope.mjs --changed <file>
 *   --bumped a,b --labels x,y [--draft true] [--action labeled] [--label x]
 *   -> JSON { inScope, adapters, reason }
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
 * (its own adapter list wins, see the workflow). `draft`: the PR is a draft.
 * `action`: the pull_request action. `labelAdded`: the label a `labeled`
 * event fired for.
 */
export function planScope({ changed = [], bumped = [], labels = [], manual = false, draft = false, action = "", labelAdded = "" }) {
  if (manual) return { inScope: true, adapters: LANES, reason: "manual dispatch" }
  // A `labeled` event that adds some OTHER label only stops the `conformance`
  // label from widening the plan; it never narrows it. Narrowing here would
  // cancel the in-scope run (same concurrency group) and post a green `gate`
  // on a head whose matrix never ran, masking an earlier failure with it.
  const otherLabelAdded = action === "labeled" && labelAdded !== SCOPE_LABEL
  // The label is the explicit override, so it outranks the draft rule.
  if (labels.includes(SCOPE_LABEL) && !otherLabelAdded) {
    return { inScope: true, adapters: LANES, reason: `label "${SCOPE_LABEL}"` }
  }
  if (draft) return { inScope: false, adapters: [], reason: "draft pull request — the suite is not run on drafts" }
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
    draft: flag("--draft") === "true",
    action: flag("--action") ?? "",
    labelAdded: flag("--label") ?? "",
  })
  process.stdout.write(`${JSON.stringify(result)}\n`)
}
