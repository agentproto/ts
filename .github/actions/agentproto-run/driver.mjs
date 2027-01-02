#!/usr/bin/env node
/**
 * Driver for the `agentproto-run` composite action.
 *
 * Boots `agentproto serve` in this workspace, waits for it to become
 * healthy, connects to its MCP endpoint (bearer token read from the
 * per-boot `.agentproto/runtime.json` this daemon itself writes), loads a
 * WORKFLOW.md via `workflow_run_file`, and polls `workflow_status` until
 * the run reaches a terminal status or `TIMEOUT_MINUTES` elapses.
 *
 * `agentproto run` (the one-shot CLI verb) is capped at one adapter session
 * dispatching one turn and has no notion of a WORKFLOW.md — real multi-step
 * orchestration (workflow_run_file, workflow_status, workflow_cancel) is
 * only exposed over the daemon's MCP transport, which is why this drives
 * `agentproto serve` over MCP instead of shelling out to `agentproto run`.
 *
 * Configuration is read entirely from environment variables (set by
 * action.yml via `env:`, never interpolated into a shell command string):
 *
 *   ADAPTER           adapter slug (e.g. "claude-code")           required
 *   WORKFLOW_PATH     path to WORKFLOW.md, relative to RUN_CWD    required
 *   WORKFLOW_INPUT    JSON string bound to `$input`                default '{}'
 *   RUN_CWD           workspace root for the daemon + sessions     default cwd
 *   TIMEOUT_MINUTES   hard ceiling on the poll loop                default '360'
 *   FIRST_REPLY_TIMEOUT_SECONDS cut a run whose agent session has shown no
 *                     tool call and no token this long after it
 *                     started (checked every 30 s)                  optional
 *   PORT              daemon HTTP port                             default '18790'
 *   ACTION_PATH       dir holding this script's own node_modules
 *                     (where `agentproto` was npm-installed)        default this dir
 *   DRIVER_RESULT_FILE where to write `{ exitCode, status, errorTexts,
 *                     artifacts, stepsDone, emptyTurn? }` for
 *                     run-with-rotation.mjs (credential rotation)   optional
 */

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
// Repo-relative: this driver always runs from the checked-out repo (the
// composite action is `uses: ./.github/actions/agentproto-run`), so the pure
// artifact-ledger helpers are on disk two levels up from `.github/actions/*/`.
import { parseArtifactMarkers } from "../../../scripts/lib/artifact-ledger.mjs"
import { detectAdapterCrash } from "./crash-signals.mjs"
import { pickDaemonToken, registryDirFor } from "./daemon-token.mjs"
import { errorLinesFromText, firstReplyWatch } from "./credential-rotation.mjs"
import { describeRunProgress, progressFingerprint } from "../../../scripts/lib/workflow-progress.mjs"
import { buildReviewSummary } from "../../../scripts/lib/review-run-summary.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))

function requireEnv(name) {
  const v = process.env[name]
  if (!v) {
    console.error(`driver: missing required env ${name}`)
    process.exit(1)
  }
  return v
}

const actionPath = process.env.ACTION_PATH ?? HERE
const adapter = requireEnv("ADAPTER")
const workflowPathInput = requireEnv("WORKFLOW_PATH")
const cwd = resolve(process.env.RUN_CWD || process.cwd())
const timeoutMinutes = Number(process.env.TIMEOUT_MINUTES ?? "360")
// Idle ceiling: cancel only after this long with NO observed progress. A run
// that keeps advancing (stage/step status, or the reviewer session's turn /
// tool-call / token counters) is never idle-cancelled — only the hard
// `timeoutMinutes` ceiling bounds it. Falls back to min(timeout, 15) so an
// unset value can never make the idle window exceed the hard ceiling.
const idleTimeoutMinutes = Number(
  process.env.IDLE_TIMEOUT_MINUTES ?? String(Math.min(timeoutMinutes, 15)),
)
// Shorter cut for a provider that answers nothing at all. Off when unset.
const firstReplySeconds = Number(process.env.FIRST_REPLY_TIMEOUT_SECONDS ?? "") || Infinity
const port = Number(process.env.PORT ?? "18790")
// Opt-in supervising session (pr-review's supervised loop): spawn one idle
// session before the run and pass its id as the run's `supervisorSessionId`,
// so every step session the run spawns records a NON-EMPTY `parentSessionId`.
// The supervisor does no model work (no initial prompt) - it is pure lineage.
const supervise = (process.env.SUPERVISOR ?? "").trim() === "true"
/** Set once the idle supervisor is spawned; retired on every exit path. */
let supervisorToRetire
/** Every session id this run's steps attached, and the MCP client that can retire them. */
const runSessionIds = new Set()
let runClient
// What this run's failure said, for run-with-rotation.mjs: the run and step
// errors, each session's last turn error, and the adapter's `[error]` lines.
// Read only through DRIVER_RESULT_FILE; never printed as a whole.
// `stepsDone` and `artifacts` tell it whether the run already did something a
// second run would repeat (a host review posted with `gh` leaves no artifact
// marker, but its step is done).
const failureEvidence = { errorTexts: [], artifacts: 0, stepsDone: 0 }

let workflowInput
try {
  workflowInput = JSON.parse(process.env.WORKFLOW_INPUT ?? "{}")
} catch (err) {
  console.error(`driver: WORKFLOW_INPUT is not valid JSON: ${err.message}`)
  process.exit(1)
}

const workflowPath = isAbsolute(workflowPathInput)
  ? workflowPathInput
  : join(cwd, workflowPathInput)
if (!existsSync(workflowPath)) {
  console.error(`driver: workflow-path not found: ${workflowPath}`)
  process.exit(1)
}

const cliSource = process.env.CLI_SOURCE ?? "npm"

// Static, zero-lookup detail for the progress heartbeat (describeRunProgress's
// `context` arg, see scripts/lib/workflow-progress.mjs) — already sitting in
// this process's own scope, unlike per-session sandbox/turn detail below
// which needs a live session_list lookup.
const reviewConfig =
  workflowInput && typeof workflowInput === "object" && workflowInput.reviewConfig &&
  typeof workflowInput.reviewConfig === "object"
    ? workflowInput.reviewConfig
    : undefined
const reviewerModel =
  typeof reviewConfig?.reviewerModel === "string" && reviewConfig.reviewerModel.trim()
    ? reviewConfig.reviewerModel.trim()
    : undefined
const maxReviewTurns = typeof reviewConfig?.maxReviewTurns === "number" ? reviewConfig.maxReviewTurns : undefined

let agentprotoBin
if (cliSource === "workspace") {
  agentprotoBin = join(cwd, "packages", "cli", "dist", "cli.mjs")
  if (!existsSync(agentprotoBin)) {
    console.error(
      `driver: workspace CLI not found at ${agentprotoBin} — run pnpm build --filter @agentproto/cli first`,
    )
    process.exit(1)
  }
} else {
  agentprotoBin = join(actionPath, "node_modules", ".bin", "agentproto")
  if (!existsSync(agentprotoBin)) {
    console.error(
      `driver: agentproto bin not found at ${agentprotoBin} — did the npm install step run?`,
    )
    process.exit(1)
  }
}

const runtimeMetaPath = join(cwd, ".agentproto", "runtime.json")
// `agentproto serve --workspace <dir>` exits fast (code 2) if the dir
// doesn't already exist — ensure it does before spawning.
await mkdir(cwd, { recursive: true })

// Optional gateway/provider key injected onto the DAEMON's own process env
// under an arbitrary name (PROVIDER_KEY_ENV). This is how an Anthropic-
// compatible gateway spawn receives its bearer: the daemon spawns the adapter
// subprocess with `filterStringEnv(process.env)` (see
// packages/driver/agent-cli/src/define-agent-cli.ts), so any string env var on
// the daemon inherits to the child. For a gateway spawn (a `base_url` option is
// set, so the runtime skips native billing-auth resolution — session-spawn.ts's
// `hasGatewayBaseUrlOption`), no auth scrub runs, so e.g. ANTHROPIC_AUTH_TOKEN
// set here survives to the child and the SDK sends it as `Authorization:
// Bearer`. Empty ⇒ no-op (backward compatible: existing callers pass neither).
const providerKeyEnv = (process.env.PROVIDER_KEY_ENV ?? "").trim()
const providerKey = process.env.PROVIDER_KEY ?? ""
const daemonEnv = { ...process.env }
// The action exports every COMPUTER_* input unconditionally; an unset one
// arrives as "" and would be read by the computer provider as a real (empty)
// value (e.g. tenantId ""). Drop empties so "empty = not set" holds.
for (const name of Object.keys(daemonEnv)) {
  if (name.startsWith("COMPUTER_") && daemonEnv[name].trim() === "") delete daemonEnv[name]
}
if (providerKeyEnv && providerKey) {
  daemonEnv[providerKeyEnv] = providerKey
  console.log(`driver: injected provider key env ${providerKeyEnv} into the daemon process env`)
}

// Timestamp fence for the agent_sessions_list fallback below — persisted
// sessions from BEFORE this boot are someone else's.
const driverStartedAt = Date.now()

console.log(
  `driver: booting agentproto serve --workspace ${cwd} --port ${port} (adapter=${adapter}, source=${cliSource})`,
)
const daemon = spawn(agentprotoBin, ["serve", "--workspace", cwd, "--port", String(port)], {
  cwd,
  stdio: ["ignore", "pipe", "pipe"],
  env: daemonEnv,
})
let daemonExited = false
daemon.on("exit", (code, signal) => {
  daemonExited = true
  console.log(`driver: daemon process exited (code=${code} signal=${signal})`)
})
daemon.stdout.on("data", (d) => process.stdout.write(`[daemon] ${d}`))
daemon.stderr.on("data", (d) => process.stderr.write(`[daemon] ${d}`))

function killDaemon() {
  if (daemonExited) return
  try {
    daemon.kill("SIGTERM")
  } catch {
    // already gone
  }
}
process.on("SIGINT", () => {
  killDaemon()
  process.exit(130)
})
process.on("SIGTERM", () => {
  killDaemon()
  process.exit(143)
})

async function waitForDaemonExit(timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (!daemonExited && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100))
  }
}

/**
 * Waits for /health, then for a valid token: the daemon answers before it writes its files, so a file that exists may be a previous daemon's.
 * Returns the token of the daemon on `port` (its own registry entry, else the workspace runtime.json of an older daemon).
 */
async function waitForDaemonToken(deadlineMs) {
  const healthUrl = `http://127.0.0.1:${port}/health`
  const registryDir = registryDirFor(daemonEnv)
  while (Date.now() < deadlineMs) {
    if (daemonExited) {
      throw new Error("daemon process exited before becoming healthy")
    }
    try {
      const res = await fetch(healthUrl)
      if (res.ok) {
        const token = await pickDaemonToken({ port, registryDir, runtimeJsonPath: runtimeMetaPath, ...(process.platform === "win32" ? {} : { expectedPid: daemon.pid }) })
        if (token) return token
      }
    } catch {
      // not up yet — keep polling
    }
    await sleep(500)
  }
  throw new Error(`timed out waiting for the daemon on port ${port}: /health and a bearer token in ${join(registryDir, `${port}.json`)} or ${runtimeMetaPath}`)
}

function parseToolResult(result) {
  const text = result?.content?.[0]?.text
  if (typeof text !== "string") {
    throw new Error(`unexpected MCP tool result shape: ${JSON.stringify(result)}`)
  }
  return JSON.parse(text)
}

async function writeGithubOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT
  if (!file) return
  await appendFile(file, `${name}=${value}\n`, "utf8")
}

const TERMINAL_STATUSES = new Set(["done", "failed", "cancelled"])

/**
 * Assembles `describeRunProgress`'s optional second argument for one poll's
 * print. The static fields (adapter/model/cliSource/maxReviewTurns) cost
 * nothing — this driver already has them in scope. Per-session sandbox
 * placement and turn count are NOT on the `run`/`workflow_status` shape at
 * all (see the `RunProgressContext` typedef in workflow-progress.mjs), so
 * this is the "small additional lookup": one `session_list` call, scoped to
 * whatever sessionIds this run's steps have actually attached so far.
 * Best-effort — a lookup failure degrades to the static fields only, never
 * breaks the heartbeat itself.
 */
async function buildProgressContext(client, run) {
  const context = {
    ...(adapter ? { adapter } : {}),
    ...(reviewerModel ? { model: reviewerModel } : {}),
    ...(cliSource ? { cliSource } : {}),
    ...(maxReviewTurns !== undefined ? { maxReviewTurns } : {}),
  }
  const sessionIds = new Set()
  for (const stage of Array.isArray(run?.stages) ? run.stages : []) {
    for (const step of Array.isArray(stage?.steps) ? stage.steps : []) {
      if (!step?.sessionId) continue
      sessionIds.add(step.sessionId)
      runSessionIds.add(step.sessionId)
      // First session to attach a sessionId, in stage/step order — this
      // driver's own lane (pr-review, pr, fix) always drives a single agent
      // session per run, so "first" is unambiguously "the" reviewer session.
      if (context.reviewerSessionId === undefined) context.reviewerSessionId = step.sessionId
    }
  }
  if (sessionIds.size === 0) return context
  try {
    const result = await client.callTool({
      name: "session_list",
      // `ids`: session_list is bounded (50 rows by default, 100 KB hard cap),
      // so ask for exactly this run's sessions instead of scanning the list.
      arguments: { full: true, includeArchived: true, ids: [...sessionIds] },
    })
    // No limit/cursor ⇒ the legacy `{ sessions: [...] }` wrapper (session_list's
    // own `itemKey`), not the `{ items, nextCursor }` page envelope — see
    // `paginated()` in packages/tool/src/transformers.ts.
    const sessions = parseToolResult(result)?.sessions
    const sessionMap = {}
    for (const s of Array.isArray(sessions) ? sessions : []) {
      if (!s?.id || !sessionIds.has(s.id)) continue
      sessionMap[s.id] = {
        ...(s.sandboxProvider ? { sandboxProvider: s.sandboxProvider } : {}),
        ...(s.sandboxId ? { sandboxId: s.sandboxId } : {}),
        ...(s.adapterSlug ? { adapterSlug: s.adapterSlug } : {}),
        ...(s.model ? { model: s.model } : {}),
        ...(s.turnsCompleted !== undefined ? { turnsCompleted: s.turnsCompleted } : {}),
        // Same session_list summary this lookup already fetched — no extra
        // session_usage round trip needed for the tool-call/token detail.
        ...(s.toolCallsThisTurn !== undefined ? { toolCallsThisTurn: s.toolCallsThisTurn } : {}),
        ...(s.tokensIn !== undefined ? { tokensIn: s.tokensIn } : {}),
        ...(s.tokensOut !== undefined ? { tokensOut: s.tokensOut } : {}),
      }
    }
    if (Object.keys(sessionMap).length > 0) context.sessions = sessionMap
  } catch (err) {
    console.error(`driver: session_list lookup for progress detail failed: ${err.message}`)
  }
  return context
}

/**
 * Coarse "is anything actually happening?" fingerprint, used ONLY to reset the
 * idle watchdog — never to decide termination on its own. Combines the
 * reviewer session's turn/tool-call/token counters, so a run that is slowly
 * thinking (one long turn, many tool calls) keeps reading as active even when
 * the stage/step status text hasn't changed for a while. Returns "" when no
 * session detail is available yet, which the caller treats as "not
 * observable" and never idle-cancels on.
 */
function activitySignature(context) {
  const sessions = context?.sessions
  if (!sessions || Object.keys(sessions).length === 0) return ""
  return Object.values(sessions)
    .map((s) =>
      [
        s.turnsCompleted ?? "",
        s.toolCallsThisTurn ?? "",
        s.tokensIn ?? "",
        s.tokensOut ?? "",
      ].join(":"),
    )
    .join("|")
}

async function main() {
  const token = await waitForDaemonToken(Date.now() + 120_000)
  console.log("driver: daemon healthy, connecting MCP client")

  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${port}/mcp`),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
  )
  const client = new Client(
    { name: "agentproto-run-driver", version: "0.1.0" },
    { capabilities: {} },
  )
  await client.connect(transport)
  runClient = client

  // Supervising session (see `supervise` above). Best-effort: a spawn failure
  // must NOT cost the review its run - log it and start the run unparented
  // rather than fail the whole lane over lineage metadata.
  let supervisorSessionId
  if (supervise) {
    try {
      const spawned = parseToolResult(
        await Promise.race([
          client.callTool({
            name: "agent_start",
            arguments: {
              adapter,
              cwd,
              label: "review-supervisor",
              // A long review/fix loop must not have its parent reaped mid-run.
              keepAlive: true,
            },
          }),
          sleep(60_000).then(() => {
            throw new Error("agent_start did not answer within 60s")
          }),
        ]),
      )
      supervisorSessionId = spawned?.id ?? spawned?.sessionId ?? spawned?.descriptor?.id
      if (supervisorSessionId) {
        supervisorToRetire = { client, id: supervisorSessionId }
        console.log(`driver: supervising session ${supervisorSessionId}`)
      }
      else console.error("driver: agent_start returned no session id - running unparented")
    } catch (err) {
      console.error(`driver: supervisor spawn failed (${err.message}) - running unparented`)
    }
  }

  const startResult = await client.callTool({
    name: "workflow_run_file",
    arguments: {
      path: workflowPath,
      input: workflowInput,
      cwd,
      ...(supervisorSessionId ? { supervisorSessionId } : {}),
    },
  })
  const started = parseToolResult(startResult)
  if (started.error) throw new Error(`workflow_run_file failed: ${started.error}`)
  const { runId } = started
  console.log(`driver: started workflow run ${runId}`)

  const pollStartedAt = Date.now()
  const pollDeadline = pollStartedAt + timeoutMinutes * 60_000
  // Re-log the fingerprint at least this often even when nothing changed, so a
  // stalled run still produces a "+Ns, still here, still stuck on X" line.
  const HEARTBEAT_MS = 30_000
  let lastProgress = ""
  let lastHeartbeatAt = 0
  // Idle watchdog: reset whenever progress or the session activity signature
  // changes. `lastActivityAt` also seeds the "no observable activity yet"
  // window, but idle cancellation only arms once we HAVE a signature.
  let lastActivityAt = pollStartedAt
  let lastActivitySig = ""
  let observedActivity = false
  const overdue = firstReplyWatch(firstReplySeconds)
  let noReply = false
  let timedOut = false
  let run
  for (;;) {
    const statusResult = await client.callTool({
      name: "workflow_status",
      arguments: { runId },
    })
    run = parseToolResult(statusResult)
    // `run.error` is ALSO a legitimate field on a normal, found WorkflowRun
    // (the failure reason once status reaches "failed") — only a MISSING
    // `status` means the tool call itself errored (e.g. "run not found").
    if (!run.status) throw new Error(`workflow_status failed: ${run.error ?? "unknown error"}`)

    // Base fingerprint drives change-detection exactly as before (stage/step
    // status only) — enrichment below (adapter/model/sandbox/turn detail)
    // rides along on whatever line actually gets printed, but never causes
    // an EXTRA print (a turn count ticking up on its own isn't a "change"
    // worth breaking the on-change throttle for; the 30s heartbeat still
    // surfaces it).
    const progress = progressFingerprint(run)
    if (progress !== lastProgress || Date.now() - lastHeartbeatAt >= HEARTBEAT_MS) {
      const context = await buildProgressContext(client, run)
      console.log(`driver: [+${Math.round((Date.now() - pollStartedAt) / 1000)}s] ${describeRunProgress(run, context)}`)
      const progressChanged = progress !== lastProgress
      lastProgress = progress
      lastHeartbeatAt = Date.now()
      // Treat EITHER a stage/step change OR a session-counter advance as
      // activity: the reviewer can grind through one long step (constant
      // status text) while its turn/tool/token counters climb, and a run can
      // also advance stages with its session counters momentarily static.
      // Both must keep the idle watchdog from firing on a run that is plainly
      // working.
      noReply = overdue(context.sessions)
      const activitySig = activitySignature(context)
      const countersAdvanced = activitySig !== "" && activitySig !== lastActivitySig
      if (activitySig !== "") lastActivitySig = activitySig
      if (progressChanged || countersAdvanced) {
        lastActivityAt = Date.now()
        observedActivity = true
      }
    }

    if (TERMINAL_STATUSES.has(run.status)) break

    // Deadline checked AFTER the status read so a run that lands terminal right
    // on the boundary is still harvested as terminal rather than cancelled.
    // Two independent ceilings: the hard wall-clock cap, and an idle cap that
    // only applies once we can actually observe progress (a stage/step change
    // or a session-counter advance).
    const idleDeadline = lastActivityAt + idleTimeoutMinutes * 60_000
    const idleExpired = observedActivity && Date.now() > idleDeadline
    const ceiling = Date.now() > pollDeadline
    if (ceiling || idleExpired || noReply) {
      timedOut = true
      // An idle cut, not the hard ceiling: the caller may try its next lane.
      if (!ceiling) failureEvidence.idleExpired = true
      const reason = ceiling
        ? `hard ceiling ${timeoutMinutes}m`
        : idleExpired
          ? `no progress for ${idleTimeoutMinutes}m`
          : `no reply from the model in ${firstReplySeconds}s`
      console.error(
        `driver: timed out (${reason}) waiting for run ${runId} — cancelling. ` +
          `Last progress: ${progress}`,
      )
      try {
        await client.callTool({ name: "workflow_cancel", arguments: { runId } })
      } catch (err) {
        console.error(`driver: workflow_cancel failed: ${err.message}`)
      }
      // Re-read post-cancel: cancelling is what makes the runner flush the
      // stage/step state (and the sessionIds) the post-mortem below needs.
      try {
        const after = parseToolResult(
          await client.callTool({ name: "workflow_status", arguments: { runId } }),
        )
        if (after?.status) run = after
      } catch (err) {
        console.error(`driver: post-cancel workflow_status failed: ${err.message}`)
      }
      // Deliberately NOT a throw. Throwing here skipped the ENTIRE post-mortem
      // below (step errors, session harvest, agent_output/agent_export dumps,
      // and the artifact ledger that tells the caller whether a review had
      // already been posted) — the one failure mode that most needs it got the
      // least diagnostics. Fall through; `timedOut` keeps the exit non-zero.
      break
    }
    await sleep(3000)
  }

  if (timedOut) {
    console.error(
      `driver: run ${runId} did not reach a terminal status within ${timeoutMinutes}m ` +
        `(status=${run.status}) — post-mortem follows, then the driver fails.`,
    )
  } else {
    console.log(`driver: run ${runId} reached terminal status=${run.status}`)
  }

  // A failed run must explain itself: surface run.error and every step error
  // (the workflow-runner puts the failure reason there — e.g. an empty-turn or
  // adapter/auth failure) so CI logs show WHY, not just that it failed.
  if (run.status !== "done") {
    if (run.error) console.error(`driver: run error: ${run.error}`)
    for (const stage of Array.isArray(run.stages) ? run.stages : []) {
      for (const step of Array.isArray(stage?.steps) ? stage.steps : []) {
        if (step?.error) console.error(`driver: step '${step.label ?? step.id ?? "?"}' error: ${step.error}`)
      }
    }
  }

  // A workflow can report status="done" even when its agent step spawned a
  // session that exited clean with ZERO work — a SILENT NO-OP that otherwise
  // reads as success and lets the calling gate pass a PR nobody reviewed. Read
  // the real session output, log it (the only place the agent's own stderr
  // surfaces in CI), and treat an empty "done" as a failure so the caller's
  // fallback reviewer takes over.
  //
  // Session-id harvest, most- to least-structured:
  //   1. run.result.sessionIds + per-step sessionId (the runner now fills
  //      these on the FAILURE path too),
  //   2. `sess_…` ids embedded in run/step error strings (e.g. "session
  //      sess_ab12cd34 ended with status 'error'"),
  //   3. LAST RESORT, only when 1+2 found nothing: `session_list`,
  //      filtered to sessions started after this driver booted the daemon —
  //      a daemon can carry persisted session state from previous runs
  //      (observed locally: an unfiltered list dumped megabytes of
  //      unrelated transcripts), so the list is diagnostic-only, never
  //      merged when structured ids exist, and never counts toward the
  //      silent-no-op gate below.
  // Without 2+3, a failed run whose state plumbing missed the id left CI
  // logs with a bare "status 'error'" and NOTHING else — undiagnosable.
  const sessionIds = new Set(Array.isArray(run?.result?.sessionIds) ? run.result.sessionIds : [])
  const stepErrors = []
  for (const stage of Array.isArray(run.stages) ? run.stages : []) {
    for (const step of Array.isArray(stage?.steps) ? stage.steps : []) {
      if (typeof step?.sessionId === "string" && step.sessionId) {
        sessionIds.add(step.sessionId)
        runSessionIds.add(step.sessionId)
      }
      if (typeof step?.error === "string" && step.error) stepErrors.push(step.error)
      if (step?.status === "done") failureEvidence.stepsDone += 1
    }
  }
  if (typeof run.error === "string" && run.error) failureEvidence.errorTexts.push(run.error)
  failureEvidence.errorTexts.push(...stepErrors)
  const SESSION_ID_RE = /sess_[A-Za-z0-9-]+/g
  for (const text of [run.error, ...stepErrors]) {
    for (const match of String(text ?? "").matchAll(SESSION_ID_RE)) sessionIds.add(match[0])
  }
  const structuredIdCount = sessionIds.size
  let listedSessions = []
  try {
    // `session_list` (NOT `agent_sessions_list`): the runner ARCHIVES every
    // session it spawned before the run goes terminal (`releaseScope` →
    // `archiveSession`), and `agent_sessions_list` hides archived rows with no
    // opt-in — so it silently returns nothing for this run's own session and
    // the provenance footer degrades to a session-less "legacy fallback" label
    // (observed on the sandboxed reviewer lane, PR #1667). `session_list` takes
    // `includeArchived`, and `full: true` returns the unprojected descriptor
    // (remote / sandboxId / adapterSessionId) this provenance record reads —
    // the same call `buildProgressContext` above already uses. `kind:
    // "agent-cli"` keeps the LAST-RESORT sweep (structuredIdCount === 0) to
    // agent sessions.
    //
    // `session_list` is bounded (50 rows by default, and a result over 100 KB
    // becomes a bare `truncated` marker — `full` rows are large). So read the
    // known ids directly, and bound the last-resort sweep to this driver's
    // own sessions with a small page.
    const listArgs =
      structuredIdCount > 0
        ? { full: true, includeArchived: true, kind: "agent-cli", ids: [...sessionIds] }
        : {
            full: true,
            includeArchived: true,
            kind: "agent-cli",
            startedSince: new Date(driverStartedAt).toISOString(),
            limit: 10,
          }
    const listed = parseToolResult(await client.callTool({ name: "session_list", arguments: listArgs }))
    listedSessions = Array.isArray(listed)
      ? listed
      : Array.isArray(listed?.sessions)
        ? listed.sessions
        : Array.isArray(listed?.items)
          ? listed.items
          : []
  } catch (err) {
    console.error(
      `driver: session_list lookup for provenance failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (structuredIdCount === 0) {
    for (const s of listedSessions) {
      if (typeof s?.id !== "string" || !s.id) continue
      const startedAt = Date.parse(String(s?.startedAt ?? ""))
      if (Number.isFinite(startedAt) && startedAt < driverStartedAt) continue
      sessionIds.add(s.id)
    }
  }
  // Same id set the provenance footer reports (run.result.sessionIds, ids
  // recovered from error text, the session_list sweep), so a step that failed
  // before any heartbeat saw its sessionId is retired too.
  for (const id of sessionIds) runSessionIds.add(id)
  console.log(
    `driver: run produced sessionIds=${JSON.stringify([...sessionIds])}` +
      (structuredIdCount === 0 && sessionIds.size > 0 ? " (recovered via agent_sessions_list)" : ""),
  )
  const failed = timedOut || run.status !== "done"
  let sawAgentOutput = false
  // Provenance record per session — session_usage (cost/tokens) + descriptor
  // (adapter, sandbox, parentSessionId=supervisor). Emitted as the `provenance`
  // output so a delivery-specific step (e.g. the review-footer stamp) can sign
  // the artifact deterministically, without the model having to know its own id
  // or cost. Verb-agnostic: /pr and /fix can reuse it for a PR-body stamp.
  const provenance = []
  // Artifact ledger — PR/review/comment records the delivery helper emitted as
  // `::agentproto-artifact::` marker lines AT CREATION TIME. Harvested from the
  // session's own output (same transport as `provenance`) and surfaced as the
  // `artifacts` output so the stamp scripts key the footer by id instead of
  // re-discovering the artifact. Best-effort: an empty ledger degrades to the
  // stamp scripts' discovery fallback (which now warns loudly).
  const artifacts = []
  // Adapter-death signals harvested from each session's RAW output — see
  // crash-signals.mjs. A run can reach status=done while the adapter inside
  // the box was OOM-killed mid-turn (agentproto/ts#1597); that must read as
  // a failure, not a green lane with no review.
  const crashSignals = []
  // Cap the dump fan-out — a pathological run should not flood the job log.
  for (const sid of [...sessionIds].slice(0, 8)) {
    const desc = listedSessions.find((s) => s?.id === sid)
    if (desc) {
      for (const field of ["lastTurnErrorMessage", "lastError", "endedReason"]) {
        if (typeof desc[field] === "string" && desc[field]) failureEvidence.errorTexts.push(desc[field])
      }
      if (desc.lastTurnEmpty === true) failureEvidence.emptyTurn = true
      console.log(
        `driver: session ${sid} descriptor: status=${desc.status} adapter=${desc.adapterSlug ?? "?"} ` +
          `label=${desc.label ?? ""} remote=${desc.remote === true} sandboxId=${desc.sandboxId ?? ""}`,
      )
      let usage = {}
      try {
        usage = parseToolResult(
          await client.callTool({ name: "session_usage", arguments: { idOrName: sid } }),
        ) || {}
      } catch (err) {
        console.error(
          `driver: session_usage ${sid} failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      provenance.push({
        sessionId: sid,
        label: desc.label ?? "",
        adapter: desc.adapterSlug ?? "",
        remote: desc.remote === true,
        sandboxId: desc.sandboxId ?? "",
        parentSessionId: desc.parentSessionId ?? "",
        model: usage.model ?? "",
        costUsd: typeof usage.costUsd === "number" ? usage.costUsd : undefined,
        tokensIn: typeof usage.tokensIn === "number" ? usage.tokensIn : undefined,
        tokensOut: typeof usage.tokensOut === "number" ? usage.tokensOut : undefined,
        source: usage.source ?? "none",
      })
    }
    let text = ""
    try {
      // On failure, dump the RAW ring buffer (clean:true strips [thought]/
      // [tool]/framing lines — exactly the adapter stderr and stack traces a
      // post-mortem needs). Keep clean output for the success path.
      const outRes = await client.callTool({
        name: "agent_output",
        arguments: { sessionId: sid, lastN: 400, clean: !failed },
      })
      const rawText = typeof outRes?.content?.[0]?.text === "string" ? outRes.content[0].text : ""
      // The tool returns JSON ({sessionId, status, lines: [...]}) — join the
      // actual lines so the emptiness check below sees the AGENT's output,
      // not the (always non-empty) JSON envelope.
      try {
        const parsed = JSON.parse(rawText)
        text = Array.isArray(parsed?.lines) ? parsed.lines.join("\n") : rawText
      } catch {
        text = rawText
      }
      console.log(`driver: ---- agent_output ${sid} ----\n${text}\n---- end agent_output ${sid} ----`)
      failureEvidence.errorTexts.push(...errorLinesFromText(text))
      if (text.trim().length > 0) sawAgentOutput = true
    } catch (err) {
      console.error(
        `driver: agent_output ${sid} failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    // Harvest artifact-ledger markers the delivery helper printed (PR/review/
    // comment ids). The clean=true success-path fetch above can strip
    // tool-result lines, so re-read RAW (clean:false) just for the harvest and
    // attach THIS session's id (the box-side helper can't know its own id).
    try {
      const harvestRes = await client.callTool({
        name: "agent_output",
        arguments: { sessionId: sid, lastN: 400, clean: false },
      })
      const harvestRaw =
        typeof harvestRes?.content?.[0]?.text === "string" ? harvestRes.content[0].text : ""
      let harvestText = harvestRaw
      try {
        const parsed = JSON.parse(harvestRaw)
        if (Array.isArray(parsed?.lines)) harvestText = parsed.lines.join("\n")
      } catch {
        // non-JSON envelope — scan the raw string as-is
      }
      for (const hit of detectAdapterCrash(harvestText)) {
        crashSignals.push(`${sid}: ${hit}`)
      }
      for (const rec of parseArtifactMarkers(harvestText, { sessionId: sid })) {
        if (artifacts.some((a) => JSON.stringify(a) === JSON.stringify(rec))) continue
        artifacts.push(rec)
        failureEvidence.artifacts = artifacts.length
        console.log(`driver: harvested artifact ${rec.kind} id=${rec.id} from session ${sid}`)
      }
    } catch (err) {
      console.error(
        `driver: artifact harvest ${sid} failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    // Empty buffer on a failed run: fall back to the daemon-captured
    // transcript (`agent_export` reads events.jsonl, which survives even
    // when the ring buffer never got a line — e.g. a spawn that died before
    // producing output).
    if (failed && text.trim().length === 0) {
      try {
        const expRes = await client.callTool({
          name: "agent_export",
          arguments: { sessionId: sid, format: "markdown" },
        })
        const transcript =
          typeof expRes?.content?.[0]?.text === "string" ? expRes.content[0].text : ""
        // Tail-cap the transcript — a long session's export can run to
        // megabytes, and the post-mortem needs the END of the conversation.
        const lines = transcript.split("\n")
        const tail = lines.slice(-200).join("\n")
        failureEvidence.errorTexts.push(...errorLinesFromText(transcript))
        console.log(
          `driver: ---- agent_export ${sid} (last ${Math.min(lines.length, 200)}/${lines.length} lines) ----\n` +
            `${tail}\n---- end agent_export ${sid} ----`,
        )
      } catch (err) {
        console.error(
          `driver: agent_export ${sid} failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  const silentNoop =
    !timedOut && run.status === "done" && (sessionIds.size === 0 || !sawAgentOutput)
  if (silentNoop) {
    console.error(
      "driver: run reached status=done but produced NO agent session output — treating " +
        "as FAILURE (silent no-op). The reviewer did not actually run; the calling job's " +
        "fallback reviewer should take over.",
    )
  }
  const adapterCrashed = !timedOut && run.status === "done" && crashSignals.length > 0
  if (adapterCrashed) {
    console.error(
      "driver: run reached status=done but a session's output shows the adapter died " +
        `inside the box (${crashSignals.join("; ")}) — treating as FAILURE so the calling ` +
        "job's fallback reviewer takes over instead of passing blind.",
    )
  }
  // Every consumer in ci.yml tests `outputs.status == 'done'`, so "timed-out"
  // reads exactly like the empty string this step used to emit when it threw —
  // no gate behaviour changes. What DOES change: `provenance` and `artifacts`
  // are now emitted on the timeout path too, so a run that posted its review
  // and THEN hung no longer looks (to the postcheck's live-head recount) like
  // nothing was posted — which is what arms a duplicate fallback review.
  const finalStatus = timedOut ? "timed-out" : silentNoop || adapterCrashed ? "failed" : run.status

  // Stage/verdict summary - the check run's title + summary, and the job's
  // step summary. Read the FULL status so step outputs (the typed review
  // verdicts) are present; the polled status is compact by design. A failure
  // here is cosmetic only: fall back to the compact run.
  let fullRun = run
  try {
    const full = parseToolResult(
      await client.callTool({ name: "workflow_status", arguments: { runId, full: true } }),
    )
    if (full?.status) fullRun = full
  } catch (err) {
    console.error(`driver: full workflow_status for the summary failed: ${err.message}`)
  }
  // One event-log page (cap 500) gives the per-EXECUTION stage rows: the run
  // record dedupes a loop step to one row per id, while the AIP-58 log has
  // every review/fix iteration.
  let runEvents
  try {
    const page = parseToolResult(
      await client.callTool({ name: "run_events", arguments: { runId } }),
    )
    runEvents = Array.isArray(page?.events) ? page.events : undefined
  } catch (err) {
    console.error(`driver: run_events for the summary failed: ${err.message}`)
  }
  const summary = buildReviewSummary(
    { ...fullRun, status: finalStatus === "timed-out" ? "failed" : finalStatus },
    {
      maxFixIterations: reviewConfig?.commands?.fix?.maxFixIterations ?? reviewConfig?.maxFixIterations ?? 3,
      ...(runEvents ? { events: runEvents } : {}),
    },
  )
  await writeGithubOutput("summary-title", summary.title)
  await writeGithubOutput("summary-verdict", summary.verdict)
  // Multi-line value: the `name<<EOF` form (never the single-line `name=value`
  // form, which truncates at the first newline).
  const summaryFile = process.env.GITHUB_STEP_SUMMARY
  if (summaryFile) {
    try {
      await appendFile(summaryFile, `${summary.summary}\n`, "utf8")
    } catch (err) {
      console.error(`driver: could not append the step summary: ${err.message}`)
    }
  }
  const outputFile = process.env.GITHUB_OUTPUT
  if (outputFile) {
    await appendFile(outputFile, `summary<<__SUMMARY_EOF__\n${summary.summary}\n__SUMMARY_EOF__\n`, "utf8")
  }
  console.log(`driver: summary: ${summary.title} (review steps=${summary.reviews}, fix steps=${summary.fixes})`)

  // Retire the idle supervisor (fast path). The outer `finally` retires it too,
  // for any path that throws before reaching here.
  if (supervisorSessionId) {
    try {
      await client.callTool({ name: "agent_kill", arguments: { sessionId: supervisorSessionId } })
      supervisorToRetire = undefined
    } catch (err) {
      console.error(`driver: supervisor kill failed: ${err.message}`)
    }
  }

  await writeGithubOutput("run-id", runId)
  await writeGithubOutput("status", finalStatus)
  // Single-line JSON (no newline) — safe for the `name=value` GITHUB_OUTPUT form.
  await writeGithubOutput("provenance", JSON.stringify(provenance))
  console.log(`driver: provenance=${JSON.stringify(provenance)}`)
  await writeGithubOutput("artifacts", JSON.stringify(artifacts))
  console.log(`driver: artifacts=${JSON.stringify(artifacts)}`)
  failureEvidence.status = finalStatus
  failureEvidence.artifacts = artifacts.length
  return finalStatus === "done" ? 0 : 1
}

let exitCode = 1
try {
  exitCode = await main()
} catch (err) {
  console.error(`driver: ${err instanceof Error ? err.message : String(err)}`)
  failureEvidence.errorTexts.push(err instanceof Error ? err.message : String(err))
  exitCode = 1
} finally {
  // Safety net: an early throw must not leave the idle supervisor behind.
  if (supervisorToRetire) {
    try {
      await supervisorToRetire.client.callTool({
        name: "agent_kill",
        arguments: { sessionId: supervisorToRetire.id },
      })
    } catch (err) {
      console.error(`driver: supervisor cleanup failed: ${err.message}`)
    }
  }
  // Retire the run's own sessions BEFORE the daemon goes away. A session that
  // is still attached keeps its sandbox: `agentproto serve` does not tear down
  // live sessions on SIGTERM, so a computer-provider box would stay attached
  // (and its fleet host awake) once this runner disappears. `agent_kill` runs
  // the normal teardown (detach, then remove the box). Best-effort, bounded.
  if (runClient && runSessionIds.size > 0) {
    await Promise.all(
      [...runSessionIds].map(async (sessionId) => {
        try {
          await Promise.race([
            runClient.callTool({ name: "agent_kill", arguments: { sessionId } }),
            new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 60_000).unref?.()),
          ])
        } catch (err) {
          console.error(`driver: retiring session ${sessionId} failed: ${err.message}`)
        }
      }),
    )
  }
  killDaemon()
  // SIGTERM makes the daemon say goodbye to the home daemon it joined
  // (AGENTPROTO_JOIN) so the reviewer's final output is captured before this
  // runner disappears — exiting right away would cut that short. Bounded; a
  // daemon with no join exits in well under a second.
  await waitForDaemonExit(35_000)
  const resultFile = (process.env.DRIVER_RESULT_FILE ?? "").trim()
  if (resultFile) {
    try {
      await writeFile(resultFile, JSON.stringify({ exitCode, ...failureEvidence }), "utf8")
    } catch (err) {
      console.error(`driver: could not write ${resultFile}: ${err.message}`)
    }
  }
}
process.exit(exitCode)
