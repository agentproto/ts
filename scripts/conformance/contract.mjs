/**
 * Harness conformance contract. Everything else in scripts/conformance/
 * imports this module; .github/workflows/harness-conformance.yml and the
 * JSON schema next to it (conformance-result.schema.json) cite it.
 *
 * The suite answers, per adapter and per harness version: does every
 * agentproto feature this harness DECLARES still work, seen through the
 * daemon API the way a user sees it (agent_start, agent_prompt,
 * agent_interrupt, session_restart, agent_set_model, agent_kill and the
 * session's event records), never through adapter internals.
 *
 * ## Result model
 *
 * Every cell (adapter x scenario) ends in exactly ONE status:
 *   pass     the scenario ran and every assertion held. An optional `reason`
 *            is a note on HOW it passed (C12's named fallback): the matrix
 *            shows "pass (see note)" and lists it. It still counts as a pass.
 *   fail     it ran and an assertion failed, or the harness errored. `error`
 *            carries the FIRST error line, never a bare exit code.
 *   n/a      the adapter does not declare the capability the scenario
 *            exercises (`reason` names it). Not a failure. A scenario run
 *            anyway in probe mode that passes is reported as `n/a` with
 *            `probe: "undeclared but works"`, so the manifest can be updated.
 *   skipped  could not run: missing credential, missing infra, a free-tier
 *            quota hit (`reason: "free quota"`), or a scenario not
 *            implemented in this delivery step. NEVER counts as a pass.
 *
 * Retry: a scenario whose run hits a KNOWN TRANSIENT harness error
 * ({@link TRANSIENT_ERRORS}, e.g. opencode's JSON-RPC -32603 "OpenCode
 * service failure") is run once more. If the retry passes the cell is `pass`
 * with `flaky: true` and the first attempt's error kept in `flakyError`; any
 * other failure is never retried.
 *
 * ## Gate (what fails the CI job)
 *   - any cell `fail`, EXCEPT a known failure: a cell matching an entry of
 *     known-failures.json (adapter, scenario, a pattern of its error, and the
 *     tracking issue URL) stays `fail` in the result and the matrix, with
 *     `knownIssue` set, but does not fail the gate. An entry without an
 *     issue URL is rejected, and a known failure that stops failing is
 *     reported so the entry gets removed;
 *   - an adapter whose harness version changed in the PR (a "bumped"
 *     adapter) with zero `pass` cells.
 *
 * ## How a scenario reads the adapter manifest
 *
 * The runner imports the adapter package the daemon will load (its built
 * `AgentCliHandle`, i.e. `adapters/<slug>/src/index.ts`) and calls
 * {@link manifestCapabilities} on it. Each scenario's `gate(caps)` returns
 * `{ applies: true }` or `{ applies: false, reason }`; `reason` becomes the
 * `n/a` reason. A few capabilities are only known once a session exists
 * (posture enforcement, ACP steering); those gates read `caps.runtime`, which
 * the runner fills from `session_capabilities` / the session descriptor of
 * its first session, and the scenario's `gateSource` says so.
 */

export const CONTRACT_VERSION = 1

export const STATUSES = Object.freeze(["pass", "fail", "n/a", "skipped"])

export const TIERS = Object.freeze({
  T0: "boot",
  T1: "one turn",
  T2: "session",
  T3: "tools",
  T4: "hooks",
  T5: "multi-session",
  T6: "lifecycle",
})

const always = () => ({ applies: true })
const declared = (ok, reason) => (ok ? { applies: true } : { applies: false, reason })

/** Canonical postures a scenario can enforce on disk. `prompt-advisory`
 *  (the harness is only told, nothing stops a write) is not enforcement. */
export const ENFORCING = new Set(["native", "spawn-config"]) // PostureEnforcement, packages/runtime/src/canonical-posture.ts

/**
 * The scenario catalogue. `implemented` lists the delivery step that ships
 * the scenario's assertions (PLAN.md, Delivery); a scenario not implemented
 * yet is reported `skipped` with reason "not implemented (step N)".
 */
export const SCENARIOS = Object.freeze([
  // T0 boot
  {
    id: "C01",
    tier: "T0",
    title: "install: the pinned harness version installs in a fresh box and version_check reports exactly the pin",
    gate: (caps) => declared(caps.npmPin !== null, "no npm-distributed harness pin in the manifest"),
    gateSource: "manifest: bin_args npx pin or install[].package@version",
    step: 1,
  },
  {
    id: "C02",
    tier: "T0",
    title: "handshake: ACP initialize succeeds; protocolVersion and capabilities recorded for the diff",
    gate: (caps) => declared(caps.protocol === "acp", `protocol is "${caps.protocol}", not ACP`),
    gateSource: "manifest: protocol",
    step: 1,
  },
  {
    id: "C03",
    tier: "T0",
    title: "MCP mount: the daemon's own MCP mount reaches the harness (the daemon sees tools/list with tools) and no mount config entry is ignored",
    gate: (caps) => declared(caps.protocol === "acp", `protocol is "${caps.protocol}": the arm receives no session mcpServers`),
    gateSource: "manifest: protocol (ACP session/new carries mcpServers)",
    step: 1,
  },
  // T1 one turn
  {
    id: "C10",
    tier: "T1",
    title: "streaming: the reply arrives as several text deltas whose concatenation is the expected text, none empty, nothing duplicated",
    gate: (caps) => declared(caps.streaming, "capabilities.streaming is not declared"),
    gateSource: "manifest: capabilities.streaming",
    step: 1,
  },
  {
    id: "C11",
    tier: "T1",
    title: "turn end: the turn ends completed, with exactly one turn-end record per prompt",
    gate: always,
    gateSource: "always",
    step: 1,
  },
  {
    id: "C12",
    tier: "T1",
    title: "model: the requested model is the one that ran; a model-less spawn runs the declared default, refuses it explicitly, or names the model it runs because the declared one does not exist there",
    gate: (caps) => declared(caps.models, "no models declared (models.default / models.allowed / a model option)"),
    gateSource: "manifest: models, options[model]",
    step: 1,
  },
  {
    id: "C13",
    tier: "T1",
    title: "usage: tokens or cost are reported for the turn",
    gate: (caps) => declared(caps.usage, caps.usageReason),
    gateSource: "manifest: protocol (ACP carries usage_update) or print.event_schema",
    step: 1,
  },
  {
    id: "C14",
    tier: "T1",
    title: "bad credential: a wrong key yields a classified, readable auth error, not a hang or a bare exit code",
    gate: (caps) => declared(caps.apiKeyAuth, "no API-key credential declared (auth.state.env)"),
    gateSource: "manifest: auth.state.env",
    step: 1,
  },
  // T2 session
  {
    id: "C20",
    tier: "T2",
    title: "memory: turn 2 recalls a word given in turn 1",
    gate: (caps) => declared(caps.multiTurn, "neither session.context_carryover nor a context-carrying continuation is declared"),
    gateSource: "manifest: session.context_carryover, continuation.supported",
    step: 1,
  },
  {
    id: "C21",
    tier: "T2",
    title: "interrupt: agent_interrupt mid-turn stops it cleanly (turn ends cancelled) and the next prompt works",
    gate: always,
    gateSource: "always (every arm can be interrupted)",
    step: 1,
  },
  {
    id: "C22",
    tier: "T2",
    title: "steering: agent_prompt during a turn is steered or queued as the session declares, and is answered",
    gate: always,
    gateSource: "runtime: session descriptor capabilities.steering decides steered vs queued",
    step: 1,
  },
  {
    id: "C23",
    tier: "T2",
    title: "resume: session_restart keeps the conversation (the turn-1 word is recalled after the restart)",
    gate: (caps) => declared(caps.resumable, "capabilities.resumable is not declared"),
    gateSource: "manifest: capabilities.resumable",
    step: 1,
  },
  {
    id: "C24",
    tier: "T2",
    title: "live model switch: agent_set_model takes effect on the next turn",
    gate: (caps) => declared(caps.models, "no models declared"),
    gateSource: "manifest: models",
    step: 1,
  },
  {
    id: "C25",
    tier: "T2",
    title: "postures: read-only and plan refuse to write a file; accept-edits and bypass write it (checked on disk)",
    gate: (caps) =>
      caps.runtime === undefined
        ? { applies: true }
        : declared(caps.runtime.enforcedPostures.length > 0, caps.runtime.postureReason),
    gateSource: "runtime: session_capabilities.canonicalPostureEnforcement (prompt-advisory is not enforcement)",
    step: 1,
  },
  // T3 tools
  { id: "C30", tier: "T3", title: "built-in tools: write then read a file; tool_call events mapped with the right status", gate: (caps) => declared(caps.toolCalls, "capabilities.tool_calls is not declared"), gateSource: "manifest: capabilities.tool_calls", step: 2 },
  { id: "C31", tier: "T3", title: "permissions: with permissionHold the request lands in the inbox; approve and deny are honored", gate: (caps) => declared(caps.toolCalls, "capabilities.tool_calls is not declared"), gateSource: "manifest: capabilities.tool_calls", step: 2 },
  { id: "C32", tier: "T3", title: "MCP: a mounted echo server is called and the daemon's own MCP mount answers a read-only tool", gate: always, gateSource: "always", step: 2 },
  // T4 hooks
  { id: "C40", tier: "T4", title: "prompt-submit hook appends context", gate: (caps) => declared(caps.hooks.includes("prompt-submit"), "no prompt-submit native hook"), gateSource: "manifest: capabilities.hooks", step: 2 },
  { id: "C41", tier: "T4", title: "tool-call hook denies a tool and the tool did not run", gate: (caps) => declared(caps.hooks.includes("tool-call"), "no tool-call native hook"), gateSource: "manifest: capabilities.hooks", step: 2 },
  { id: "C42", tier: "T4", title: "turn-end hook fires once per turn", gate: (caps) => declared(caps.hooks.includes("turn-end"), "no turn-end native hook"), gateSource: "manifest: capabilities.hooks", step: 2 },
  { id: "C43", tier: "T4", title: "clerk hook (AIP-68) runs after the turn when configured", gate: (caps) => declared(caps.hooks.includes("turn-end"), "no turn-end native hook"), gateSource: "manifest: capabilities.hooks", step: 2 },
  // T5 multi-session
  { id: "C50", tier: "T5", title: "parent/child: a child's message_parent reaches and wakes the parent", gate: always, gateSource: "always", step: 3 },
  { id: "C51", tier: "T5", title: "peer messaging: message_send by label is routed and answered", gate: always, gateSource: "always", step: 3 },
  { id: "C52", tier: "T5", title: "drive rights: allowPromptFrom admits the named peer and refuses others", gate: always, gateSource: "always", step: 3 },
  // T6 lifecycle
  { id: "C60", tier: "T6", title: "kill: agent_kill ends the process, status killed, no orphan process", gate: always, gateSource: "always", step: 3 },
  { id: "C61", tier: "T6", title: "crash classification: a forced adapter exit is reported as crashed with its error", gate: always, gateSource: "always", step: 3 },
])

export const SCENARIO_IDS = Object.freeze(SCENARIOS.map((s) => s.id))
export const scenarioById = (id) => SCENARIOS.find((s) => s.id === id)

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** `<pkg>@<version>` → { package, version } (scoped names included). */
function splitSpec(spec) {
  const at = spec.lastIndexOf("@")
  if (at > 0 && SEMVER.test(spec.slice(at + 1))) return { package: spec.slice(0, at), version: spec.slice(at + 1) }
  return null
}

/** Print event schemas known to carry usage records. */
const USAGE_PRINT_SCHEMAS = new Set(["claude-stream-json"])

/**
 * Declared capabilities of one adapter, read from its manifest (the built
 * `AgentCliHandle`). Pure. `runtime` (optional) adds what only a live
 * session reports: { enforcedPostures: string[], postureReason, steering }.
 */
export function manifestCapabilities(handle, runtime) {
  const caps = handle.capabilities ?? {}
  let npmPin = null
  if (handle.bin === "npx") {
    const target = (handle.bin_args ?? []).find((arg) => !arg.startsWith("-"))
    if (target) npmPin = splitSpec(target)
  }
  if (!npmPin) {
    for (const install of handle.install ?? []) {
      if (install.method !== "npm" || typeof install.package !== "string") continue
      if (install.package.startsWith("@agentproto/")) continue
      npmPin = splitSpec(install.package)
      if (npmPin) break
    }
  }
  const printSchema = handle.print?.event_schema
  const usage = handle.protocol === "acp" || USAGE_PRINT_SCHEMAS.has(printSchema)
  const continuations = handle.continuation?.supported ?? []
  return {
    slug: handle.id,
    protocol: handle.protocol,
    npmPin,
    versionCheck: handle.version_check ?? null,
    streaming: caps.streaming === true,
    toolCalls: caps.tool_calls === true,
    resumable: caps.resumable === true,
    models:
      Boolean(handle.models?.default) ||
      (handle.models?.allowed?.length ?? 0) > 0 ||
      (handle.options ?? []).some((o) => o.id === "model"),
    defaultModel: handle.models?.default ?? null,
    usage,
    usageReason: usage ? null : `print arm "${printSchema ?? "?"}" carries no usage records`,
    apiKeyAuth: (handle.auth?.state?.env ?? []).length > 0,
    multiTurn:
      handle.session?.context_carryover === true ||
      continuations.includes("native-resume") ||
      continuations.includes("transcript"),
    hooks: (caps.hooks ?? []).map((h) => h.event),
    ...(runtime ? { runtime } : {}),
  }
}

/** Fold session_capabilities into the `runtime` facts gates read. Pure. */
export function runtimeCapabilities(sessionCapabilities, descriptor) {
  const enforcement = sessionCapabilities?.canonicalPostureEnforcement ?? {}
  const enforcedPostures = Object.entries(enforcement)
    .filter(([posture, how]) => posture !== "default" && ENFORCING.has(how))
    .map(([posture]) => posture)
  const advisory = Object.entries(enforcement).filter(([p, how]) => p !== "default" && !ENFORCING.has(how))
  return {
    enforcedPostures,
    postureReason:
      enforcedPostures.length > 0
        ? null
        : `no posture is enforced (${advisory.map(([p, how]) => `${p}: ${how}`).join(", ") || "none reported"})`,
    steering: descriptor?.capabilities?.steering === true,
  }
}

/** Decide one cell's applicability. Pure. */
export function gateCell(scenario, caps) {
  if (scenario.step > 1) return { applies: false, status: "skipped", reason: `not implemented (delivery step ${scenario.step})` }
  const gate = scenario.gate(caps)
  return gate.applies ? { applies: true } : { applies: false, status: "n/a", reason: gate.reason }
}

/** Harness errors worth exactly one retry (transient upstream failures). */
export const TRANSIENT_ERRORS = Object.freeze([
  /OpenCode service failure/i,
  /\b-32603\b.*service/i,
  // OpenRouter distinguishes a temporary upstream limit from an exhausted
  // key budget or the account's free quota.
  /:free is temporarily rate-limited upstream\. Please retry shortly\b/i,
  // opencode's RPC dispatcher catches a thrown handler and replies
  // `{code:-32603,message:'Internal error'}` after logging a multi-line
  // `Error handling request <request> <error>` stderr dump. Match BOTH the
  // code and the message so only a genuine -32603/Internal error retries — a
  // -32602 invalid-params refusal, a permission/validation error, or the bare
  // dump header does not.
  /code:\s*-32603\b[\s\S]{0,300}?message:\s*['"]?Internal error\b/i,
])
/** Errors that mean "no free quota left": the cell is skipped, not failed. */
export const QUOTA_ERRORS = Object.freeze([/Free usage limit reached/i, /free (tier )?quota/i])

export const isTransient = (error) => TRANSIENT_ERRORS.some((re) => re.test(String(error ?? "")))
export const isQuota = (error) => QUOTA_ERRORS.some((re) => re.test(String(error ?? "")))

/** A cell, validated. `error` is the first error line of a failed cell. */
export function makeCell({ adapter, scenario, status, reason = null, error = null, evidence = {}, durationMs = 0, costUsd = null, probe = null, flaky = false, flakyError = null }) {
  if (!STATUSES.includes(status)) throw new Error(`contract: bad status ${status}`)
  if (status === "fail" && !error) throw new Error(`contract: a fail cell needs its first error line (${adapter} ${scenario})`)
  if ((status === "n/a" || status === "skipped") && !reason) throw new Error(`contract: a ${status} cell needs a reason (${adapter} ${scenario})`)
  if (flaky && (status !== "pass" || !flakyError)) throw new Error(`contract: flaky is only a pass after a retried transient error (${adapter} ${scenario})`)
  return { adapter, scenario, status, reason, error, evidence, durationMs, costUsd, probe, flaky, flakyError }
}

/** First error-looking line of a text, ANSI stripped; else its first line. Pure. */
export function firstErrorLine(text) {
  const lines = String(text ?? "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
  return lines.find((l) => /(\[error\]|\berror\b|Error:|refus|denied|invalid|unauthori[sz]ed|forbidden|\b40[13]\b|not found|exited)/i.test(l)) ?? lines[0] ?? null
}

/** Validate known-failures.json entries. Pure. Throws. */
export function readKnownFailures(entries) {
  if (!Array.isArray(entries)) throw new Error("known-failures: expected an array")
  return entries.map((e, i) => {
    if (!e.adapter || !SCENARIO_IDS.includes(e.scenario)) throw new Error(`known-failures[${i}]: adapter and a known scenario id are required`)
    if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(e.issue ?? "")) throw new Error(`known-failures[${i}]: issue must be a GitHub issue URL`)
    if (!e.match) throw new Error(`known-failures[${i}]: match (a pattern of the cell error) is required`)
    return { ...e, re: new RegExp(e.match, "i") }
  })
}

/** Stamp `knownIssue` on the fail cells a known failure covers. Pure. */
export function applyKnownFailures(cells, known, placement) {
  return cells.map((c) => {
    const hit = known.find((k) => (!k.placement || k.placement === placement) && k.adapter === c.adapter && k.scenario === c.scenario && c.status === "fail" && k.re.test(c.error ?? ""))
    return hit ? { ...c, knownIssue: hit.issue } : c
  })
}

/**
 * Gate verdict over a result's cells. Pure. `bumped` lists the adapters
 * whose harness version changed (from the pin planner). A fail cell carrying
 * `knownIssue` is reported, not gated.
 */
export function gateVerdict(cells, bumped = []) {
  const failed = cells.filter((c) => c.status === "fail" && !c.knownIssue)
  const reasons = failed.map((c) => `${c.adapter} ${c.scenario}: ${c.error}`)
  for (const adapter of bumped) {
    if (!cells.some((c) => c.adapter === adapter && c.status === "pass")) {
      reasons.push(`${adapter}: harness version changed but no scenario passed`)
    }
  }
  return { ok: reasons.length === 0, reasons }
}

/** Validate a whole result object against the contract. Throws. Pure. */
export function validateResult(result) {
  const need = (cond, msg) => {
    if (!cond) throw new Error(`contract: ${msg}`)
  }
  need(result && result.contractVersion === CONTRACT_VERSION, "contractVersion mismatch")
  need(["local", "e2b", "computer"].includes(result.placement), `unknown placement ${result.placement}`)
  need(Array.isArray(result.cells), "cells must be an array")
  for (const cell of result.cells) {
    need(STATUSES.includes(cell.status), `bad status ${cell.status}`)
    need(SCENARIO_IDS.includes(cell.scenario), `unknown scenario ${cell.scenario}`)
    if (cell.status === "fail") need(typeof cell.error === "string" && cell.error.length > 0, `${cell.adapter} ${cell.scenario} fail without error`)
    if (cell.status === "n/a" || cell.status === "skipped") need(typeof cell.reason === "string" && cell.reason.length > 0, `${cell.adapter} ${cell.scenario} ${cell.status} without reason`)
  }
  need(result.gate && typeof result.gate.ok === "boolean", "gate missing")
  return result
}

/** Markdown matrix (job summary). Pure. */
export function renderMatrix(result) {
  const adapters = [...new Set(result.cells.map((c) => c.adapter))]
  const scenarios = SCENARIO_IDS.filter((id) => result.cells.some((c) => c.scenario === id))
  const icon = { pass: "pass", fail: "**FAIL**", "n/a": "n/a", skipped: "skipped" }
  const label = (c) => (c.status === "pass" && c.flaky ? "pass (flaky)" : c.status === "pass" && c.reason ? "pass (see note)" : c.knownIssue ? `**FAIL** (known: ${c.knownIssue.split("/").pop()})` : icon[c.status])
  const lines = []
  lines.push(`## Harness conformance (${result.placement})`)
  lines.push("")
  lines.push(`Commit under test: \`${result.bundle?.commit ?? result.commit ?? "?"}\`${result.bundle?.dirty ? " (dirty tree)" : ""}`)
  for (const [adapter, box] of Object.entries(result.boxes ?? {})) {
    lines.push(`- ${adapter}: ran in box \`${box.sandboxId ?? "?"}\`, agentproto \`${box.cliVersion ?? "?"}\`, harness \`${box.harnessVersion ?? "?"}\``)
  }
  lines.push("")
  lines.push(`| scenario | ${adapters.join(" | ")} |`)
  lines.push(`|---|${adapters.map(() => "---").join("|")}|`)
  for (const id of scenarios) {
    const row = adapters.map((a) => {
      const c = result.cells.find((x) => x.adapter === a && x.scenario === id)
      return c ? label(c) : ""
    })
    lines.push(`| ${id} ${scenarioById(id).title.split(":")[0]} | ${row.join(" | ")} |`)
  }
  const notes = result.cells.filter((c) => c.status !== "pass" || c.flaky || c.reason)
  if (notes.length > 0) {
    lines.push("")
    lines.push("| adapter | scenario | status | why |")
    lines.push("|---|---|---|---|")
    for (const c of notes) lines.push(`| ${c.adapter} | ${c.scenario} | ${label(c)} | ${(c.error ?? c.reason ?? (c.flaky ? `passed on retry after: ${c.flakyError}` : "")).replace(/\|/g, "/").slice(0, 300)}${c.knownIssue ? ` (tracked: ${c.knownIssue})` : ""} |`)
  }
  lines.push("")
  lines.push(result.gate.ok ? "Gate: **pass**" : `Gate: **FAIL**\n\n${result.gate.reasons.map((r) => `- ${r}`).join("\n")}`)
  if (typeof result.totalCostUsd === "number") lines.push(`\nTotal model cost: $${result.totalCostUsd.toFixed(4)}`)
  lines.push("")
  return lines.join("\n")
}
