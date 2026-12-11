#!/usr/bin/env node
/**
 * Harness conformance runner. Contract: ./contract.mjs.
 *
 * Boots a real `agentproto serve` (this checkout's CLI) with an isolated
 * HOME, and runs the step-1 scenarios (T0, T1, T2) per adapter lane through
 * the daemon API. Placements:
 *   --placement e2b    sessions run in an e2b box. The box runs THIS commit:
 *                      bundle.mjs packs the PR's CLI + adapters, the e2b
 *                      provider uploads the tarballs, a setup command
 *                      installs them and the pinned harness CLI, and the
 *                      result records what the box actually ran.
 *   --placement local  sessions run on this machine (debugging); same
 *                      scenarios, same result file.
 *
 * Lanes (cheapest tool-capable model per harness, never a paid fallback on
 * the free lane). Lanes run concurrently (one e2b box each); scenarios within
 * a lane stay serial because they share sessions and order (see RUN_ORDER).
 *   opencode     free models only (Go free ids when OPENCODE_GO_API_KEY is set), first one the PINNED opencode lists after a
 *                catalog refresh: deepseek-v4.1-flash-free, mimo-v2.6-flash-free
 *                (with big-pickle as a last-resort zero-priced fallback).
 *                No credential: free models take none.
 *   claude-code  claude-haiku-5-5 (switch: claude-sonnet-5-5), CLAUDE_CODE_OAUTH_TOKEN.
 *   mastracode   openrouter/qwen/qwen3.7-flash (switch: openrouter/qwen/qwen3-coder-30b-a3b-instruct),
 *                OPENROUTER_API_KEY; skipped without it. Cheap open-weight tool-calling models, never Claude.
 * A lane without its credential is reported `skipped`, never run on another key.
 *
 * Usage:
 *   node scripts/conformance/run.mjs --placement e2b|local
 *     [--adapters opencode,claude-code,mastracode] [--scenarios C10,C11 | --tiers T0,T1,T2]
 *     [--bumped opencode] [--base-ref origin/main] [--out conformance-result.json]
 *     [--max-cost-usd 0.25] [--lane-concurrency 3] [--bundle <dir>] [--keep-home]
 *
 * `--lane-concurrency` (env CONFORMANCE_LANE_CONCURRENCY, default 3) caps how
 * many adapter lanes run at once. Each lane owns its box, HOME-scoped cwd and
 * sessions, so a cap of N never runs two scenarios of the same lane together.
 */

import { execFile, execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { BOX_UPLOAD, REPO_ROOT, buildBundle, installCommands } from "./bundle.mjs"
import {
  CONTRACT_VERSION,
  applyKnownFailures,
  readKnownFailures,
  SCENARIOS,
  firstErrorLine,
  gateCell,
  gateVerdict,
  isQuota,
  isTransient,
  makeCell,
  manifestCapabilities,
  renderMatrix,
  runtimeCapabilities,
  scenarioById,
  validateResult,
} from "./contract.mjs"
import { startDaemon } from "./daemon.mjs"
import { RUN_ORDER, SCENARIO_FUNCTIONS, execWhereSessionRuns } from "./scenarios.mjs"
import { parseAdapterSource } from "../check-adapter-pins.mjs"
import { pickFreeModel } from "../adapter-pin-smoke.mjs"

const execFileAsync = promisify(execFile)

// The two free ids this repo already drives elsewhere (`.github/AGENT.md`,
// `.github/agentic-review.json`), in ladder order. A free id that the pinned
// opencode no longer lists is skipped, and `freeLadder` still falls back to
// the first zero-priced model it does list (e.g. big-pickle).
export const OPENCODE_FREE_LADDER = ["opencode/deepseek-v4.1-flash-free", "opencode/mimo-v2.6-flash-free"]
// The Go route's own free ids. The Zen free limit is per IP and shared by every
// key and model, and shared CI/box IPs exhaust it; the Go route has a separate
// free allowance that a Go key reaches. `freeLadder` falls back to the first
// zero-priced id the pinned opencode lists when these drift.
// `iceman-contributor-free` is deliberately absent: since its backend changed
// the reasoning format it returns (2026-12-09) it rejects the `reasoning_details`
// replayed on a second turn (HTTP 400 "cannot preserve this message field
// across protocols"), which breaks every multi-turn scenario (C20, C21, C22)
// and the live model switch (C24) when it is the target.
export const OPENCODE_GO_FREE_LADDER = ["opencode-go/subq-savant-1.4-free"]
const BOX_BOOT_ATTEMPTS = 3
const MODEL_NOT_LISTED = /model not found/i
export const MASTRACODE_MAX_COST_USD = 1
// The tool schemas require the long-context Flash endpoint. Bound its
// OpenRouter output reservation with the conformance preload below.
export const MASTRACODE_MODEL = "openrouter/qwen/qwen3.7-flash"
export const MASTRACODE_ALT_MODEL = "openrouter/qwen/qwen3-coder-30b-a3b-instruct"
const BAD_ANTHROPIC_KEY = "sk-ant-api03-conformance-invalid-key-0000000000000000000000000000000000000000"

/**
 * Run `fn` over `items` with at most `limit` in flight, preserving input
 * order in the result. A rejection stops new work but every started item is
 * awaited before the first error is rethrown. Pure enough to unit test.
 */
export async function mapLimit(items, limit, fn) {
  const max = Math.max(1, Math.floor(limit) || 1)
  const results = new Array(items.length)
  let next = 0
  let firstError = null
  const worker = async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      if (firstError) return
      try {
        results[i] = await fn(items[i], i)
      } catch (error) {
        firstError ??= error
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(max, items.length) }, worker))
  if (firstError) throw firstError
  return results
}

/** Free models listed by the pinned opencode's refreshed catalog, ladder order. Pure. */
export function freeLadder(verboseModels, ladder = OPENCODE_FREE_LADDER) {
  const listed = new Set()
  let current = null
  for (const line of String(verboseModels).split("\n")) {
    const header = /^([\w.-]+\/[\w.:/-]+)$/.exec(line.trim())
    if (header) current = header[1]
    if (current) listed.add(current)
  }
  const free = new Set()
  const zeroPriced = pickFreeModel(verboseModels) // validates the verbose shape
  for (const id of ladder) if (listed.has(id) && /(-free$|\/big-pickle$)/.test(id)) free.add(id)
  if (free.size === 0 && zeroPriced && /(-free$|\/big-pickle$)/.test(zeroPriced)) free.add(zeroPriced)
  return [...free]
}

function parseArgs(argv) {
  const flag = (name, fallback = null) => {
    const i = argv.indexOf(name)
    return i === -1 ? fallback : argv[i + 1]
  }
  const list = (v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : [])
  const placement = flag("--placement", "local")
  if (!["local", "e2b"].includes(placement)) throw new Error(`--placement must be local or e2b, got ${placement}`)
  const tiers = list(flag("--tiers", "T0,T1,T2"))
  const scenarios = list(flag("--scenarios")) .length > 0 ? list(flag("--scenarios")) : SCENARIOS.filter((s) => tiers.includes(s.tier)).map((s) => s.id)
  return {
    placement,
    adapters: list(flag("--adapters", "opencode,claude-code,mastracode")),
    scenarios,
    bumped: list(flag("--bumped")),
    baseRef: flag("--base-ref"),
    out: resolve(flag("--out", "conformance-result.json")),
    maxCostUsd: Number(flag("--max-cost-usd", "0.25")),
    laneConcurrency: Number(flag("--lane-concurrency", process.env.CONFORMANCE_LANE_CONCURRENCY ?? "3")),
    bundleDir: flag("--bundle"),
    keepHome: argv.includes("--keep-home"),
    cli: resolve(flag("--cli", join(REPO_ROOT, "packages/cli/dist/cli.mjs"))),
  }
}

async function loadHandle(slug) {
  const mod = await import(join(REPO_ROOT, "adapters", slug, "dist", "index.mjs"))
  const handle = Object.values(mod).find((v) => v && typeof v === "object" && v.id === slug && v.bin)
  if (!handle) throw new Error(`adapter ${slug}: no AgentCliHandle export with id "${slug}"`)
  return handle
}

/** Version of the adapter's npm pin on a base ref (for the handshake diff). */
function basePinVersion(baseRef, slug, pkg) {
  try {
    const source = execFileSync("git", ["show", `${baseRef}:adapters/${slug}/src/index.ts`], { cwd: REPO_ROOT, encoding: "utf8" })
    return parseAdapterSource(source).find((p) => p.package === pkg)?.pinned ?? null
  } catch {
    return null
  }
}

async function opencodeFreeModels(env, pin, provider = "opencode", ladder = OPENCODE_FREE_LADDER) {
  const { stdout } = await execFileAsync("npx", ["-y", `${pin.package}@${pin.version}`, "models", provider, "--refresh", "--verbose"], {
    env,
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  return freeLadder(stdout, ladder)
}

/**
 * Fresh, empty mastracode app data dir for a run. mastracode reads its
 * credentials from `<appDataDir>/auth.json` and its provider resolver PREFERS
 * a stored claude-max OAuth login over an API key (ANTHROPIC_API_KEY, and the
 * OPENROUTER_API_KEY this lane uses), so a box or machine with an exhausted
 * subscription login never reaches the API key. Pointing
 * MASTRA_APP_DATA_DIR here (no auth.json) forces the API-key path. A literal
 * /tmp path, because the same value has to be valid inside an e2b box too.
 */
export function mastracodeAppDataDir(runId) {
  return `/tmp/agentproto-mastracode-conformance-${runId}`
}

/**
 * The mastracode lane: very low-priced open-weight tool-calling Qwen models
 * through OpenRouter (mastracode routes by the `<provider>/<id>` prefix and
 * reads `OPENROUTER_API_KEY`); the second model is for the live switch. No
 * Claude model. `auth` is explicit, like claude-code, so the key is injected
 * deterministically instead of relying on ambient env; `passthrough` carries it
 * (and the fresh app data dir) into an e2b box. Without the fresh dir, a stored
 * claude-max login takes precedence over the key. No key: the lane is skipped,
 * never run on another credential.
 */
export function mastracodeLane(env = {}) {
  if (!env.OPENROUTER_API_KEY) {
    return { adapter: "mastracode", skip: "no credential: OPENROUTER_API_KEY is not set for the mastracode lane" }
  }
  return {
    adapter: "mastracode",
    // OpenRouter reserves max output x output price per request (mastracode
    // sends no max_tokens), so a cheap model keeps the reserve far below the balance.
    model: MASTRACODE_MODEL,
    altModel: MASTRACODE_ALT_MODEL,
    auth: { mode: "api-key", apiKey: env.OPENROUTER_API_KEY },
    badAuth: { auth: { mode: "api-key", apiKey: "sk-or-v1-" + "0".repeat(64) } },
    passthrough: [
      "OPENROUTER_API_KEY",
      "MASTRA_APP_DATA_DIR",
      "MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY",
      "MASTRACODE_DISABLE_TITLE_GENERATION",
      "NODE_OPTIONS",
    ],
    // Per-session cost cap. mastracode's large system prompt per turn can cross
    // the suite-wide default ($0.25) over a long lane, and the daemon then kills
    // the session ("cost-cap-exceeded"), so every later prompt fails with "not alive".
    maxCostUsd: MASTRACODE_MAX_COST_USD,
  }
}

/** Lane = how this adapter is driven in this run, or why it cannot run. */
async function buildLane(slug, env) {
  const oauth = env.CLAUDE_CODE_OAUTH_TOKEN
  switch (slug) {
    case "opencode": {
      const handle = await loadHandle(slug)
      const pin = manifestCapabilities(handle).npmPin
      // With a Go key the lane runs on the Go route's own free ids (a separate
      // allowance from the per-IP Zen one); without it, the anonymous Zen free
      // ladder, which shared IPs can exhaust (the cells are then `skipped`).
      const goKey = env.OPENCODE_GO_API_KEY
      const models = goKey
        ? await opencodeFreeModels({ ...env, OPENCODE_API_KEY: goKey }, pin, "opencode-go", OPENCODE_GO_FREE_LADDER)
        : await opencodeFreeModels(env, pin)
      if (models.length === 0) return { adapter: slug, skip: "no free model from the ladder is listed by the pinned opencode" }
      return {
        adapter: slug,
        model: models[0],
        altModel: models[1] ?? null,
        // Free ids only: the Go key never funds a paid id (the ladder and the
        // `-free` filter in `freeLadder` keep it so).
        freeLane: true,
        ...(goKey ? { auth: { mode: "api-key", apiKey: goKey } } : {}),
        passthrough: [],
        badAuth: { auth: { mode: "api-key", apiKey: "sk-conformance-invalid-opencode-key" } },
      }
    }
    case "claude-code":
      if (!oauth) return { adapter: slug, skip: "no credential: CLAUDE_CODE_OAUTH_TOKEN is not set" }
      return {
        adapter: slug,
        model: "claude-haiku-5-5",
        altModel: "claude-sonnet-5-5",
        auth: { mode: "subscription", token: oauth },
        badAuth: { auth: { mode: "subscription", token: BAD_ANTHROPIC_KEY } },
        passthrough: ["CLAUDE_CODE_OAUTH_TOKEN"],
      }
    case "mastracode":
      return mastracodeLane(env)
    default:
      return { adapter: slug, skip: `no conformance lane for ${slug} yet (delivery step 4)` }
  }
}

function descriptorSandboxId(descriptor) {
  return descriptor.sandboxId ?? descriptor.sandbox?.id ?? descriptor.sandbox?.sandboxId ?? descriptor.remote?.sandboxId ?? null
}

async function runLane({ args, daemon, lane, env, localEnv, bundle, runId }) {
  const cells = []
  const record = { model: lane.model ?? null, altModel: lane.altModel ?? null, handshake: null, capabilityDiff: null }
  const ids = RUN_ORDER.filter((id) => args.scenarios.includes(id))
  const later = args.scenarios.filter((id) => !RUN_ORDER.includes(id))
  for (const id of later) cells.push(makeCell({ adapter: lane.adapter, scenario: id, status: "skipped", reason: `not implemented (delivery step ${scenarioById(id).step})` }))
  if (lane.skip) {
    for (const id of ids) cells.push(makeCell({ adapter: lane.adapter, scenario: id, status: "skipped", reason: lane.skip }))
    return { cells, record, box: null }
  }
  const handle = await loadHandle(lane.adapter)
  let caps = manifestCapabilities(handle)
  record.capabilities = caps
  const laneCwd = mkdtempSync(join(localEnv.HOME, `cwd-${lane.adapter}-`))
  const ctx = {
    daemon,
    lane,
    handle,
    caps,
    runId,
    maxCostUsd: lane.maxCostUsd ?? args.maxCostUsd,
    shared: {},
    sessions: [],
    record,
    localEnv,
    box: null,
    anchor: null,
    baseVersion: args.baseRef && caps.npmPin ? basePinVersion(args.baseRef, lane.adapter, caps.npmPin.package) : null,
    placementArgs: () => {
      if (args.placement === "local") return { cwd: laneCwd }
      if (ctx.box) return { cwd: laneCwd, sandbox: { provider: "e2b", reuse: ctx.box.sandboxId, config: {}, env: { passthrough: lane.passthrough } } }
      return {
        cwd: laneCwd,
        sandbox: {
          provider: "e2b",
          config: {
            // By alias, not by the CLI's baked id: an id only exists in the
            // E2B workspace that built it, an alias resolves in the workspace
            // the E2B_API_KEY belongs to. Override with CONFORMANCE_E2B_TEMPLATE.
            template: process.env.CONFORMANCE_E2B_TEMPLATE || "agentproto-workstation",
            updateCliOnBoot: false,
            restartDaemon: true,
            timeoutMs: 45 * 60_000,
            uploads: [{ from: bundle.tar, to: BOX_UPLOAD }],
            setupCommands: [
              // The session cwd is a host path; the box gets the same path so
              // the harness spawns there and C25 checks files at one path.
              `sudo mkdir -p '${laneCwd}' && sudo chown -R "$(id -u):$(id -g)" '${laneCwd}'`,
              ...installCommands(),
              `set -e; sudo npm i -g --no-audit --no-fund ${caps.npmPin.package}@${caps.npmPin.version} > /tmp/harness-install.log 2>&1 || { tail -20 /tmp/harness-install.log; exit 1; }`,
            ],
          },
          env: { passthrough: lane.passthrough },
        },
      }
    },
  }

  // e2b: one box per lane, booted by an idle anchor session killed last.
  if (args.placement === "e2b") {
    const { startSession } = await import("./scenarios.mjs")
    try {
      // The Go route's free ids come and go: a fresh box sometimes does not
      // list the lane's model yet ("model not found"). A new box usually does,
      // so retry the boot before calling the lane failed.
      let anchor
      for (let attempt = 1; ; attempt++) {
        try {
          anchor = await startSession(ctx, { label: "box" })
          break
        } catch (error) {
          if (attempt >= BOX_BOOT_ATTEMPTS || !MODEL_NOT_LISTED.test(String(error.message))) throw error
          console.error(`[conformance] ${lane.adapter}: ${lane.model} not listed in the box, booting again (${attempt}/${BOX_BOOT_ATTEMPTS})`)
        }
      }
      ctx.anchor = anchor.id
      const sandboxId = descriptorSandboxId(anchor.descriptor)
      if (!sandboxId) throw new Error(`the anchor session reports no sandbox id: ${JSON.stringify(anchor.descriptor).slice(0, 300)}`)
      ctx.box = { provider: "e2b", sandboxId }
      // What the box runs, read once it is up (a later scenario may lose it).
      ctx.boxInfo = await readBox(ctx).catch((e) => ({ sandboxId, error: firstErrorLine(e.message) }))
    } catch (error) {
      const reason = `box boot failed: ${firstErrorLine(error.message)}`
      for (const id of ids) cells.push(makeCell({ adapter: lane.adapter, scenario: id, status: isQuota(error.message) ? "skipped" : "fail", ...(isQuota(error.message) ? { reason: "free quota" } : { error: reason }) }))
      return { cells, record, box: null, ctx }
    }
  }

  // Runtime capabilities (posture enforcement, steering) from the first session.
  try {
    const { startSession } = await import("./scenarios.mjs")
    if (!ctx.shared.main) ctx.shared.main = await startSession(ctx, { label: "main" })
    const sc = await daemon.call("session_capabilities", { sessionId: ctx.shared.main.id })
    caps = manifestCapabilities(handle, runtimeCapabilities(sc, ctx.shared.main.descriptor))
    ctx.caps = caps
    record.capabilities = caps
  } catch (error) {
    const reason = firstErrorLine(error.message)
    for (const id of ids) cells.push(makeCell({ adapter: lane.adapter, scenario: id, status: "fail", error: `session start failed: ${reason}` }))
    return { cells, record, box: ctx.box, ctx }
  }

  for (const id of ids) {
    const scenario = scenarioById(id)
    const gate = gateCell(scenario, caps)
    if (!gate.applies) {
      cells.push(makeCell({ adapter: lane.adapter, scenario: id, status: gate.status, reason: gate.reason }))
      continue
    }
    const started = Date.now()
    let outcome = await runOnce(ctx, id)
    let flakyError = null
    if (outcome.status === "fail" && isTransient(outcome.rawError ?? outcome.error)) {
      flakyError = outcome.error
      if (["C10", "C11", "C12", "C13"].includes(id)) delete ctx.shared.mainTurn
      outcome = await runOnce(ctx, id)
    }
    const durationMs = Date.now() - started
    if (outcome.status === "fail" && isQuota(outcome.error)) {
      cells.push(makeCell({ adapter: lane.adapter, scenario: id, status: "skipped", reason: `free quota: ${outcome.error}`, durationMs, evidence: outcome.evidence }))
      continue
    }
    cells.push(
      makeCell({
        adapter: lane.adapter,
        scenario: id,
        status: outcome.status,
        reason: outcome.reason ?? null,
        error: outcome.error ?? null,
        evidence: outcome.evidence ?? {},
        durationMs,
        ...(flakyError && outcome.status === "pass" ? { flaky: true, flakyError } : {}),
      }),
    )
    console.error(`[conformance] ${lane.adapter} ${id}: ${outcome.status}${outcome.error ? ` (${outcome.error})` : ""}${flakyError && outcome.status === "pass" ? " (flaky)" : ""}`)
  }
  return { cells, record, box: ctx.box, ctx }
}

async function runOnce(ctx, id) {
  try {
    return await SCENARIO_FUNCTIONS[id](ctx)
  } catch (error) {
    return { status: "fail", error: firstErrorLine(error.message) ?? String(error), evidence: {} }
  }
}

/** What the box actually ran, read from inside it. */
async function readBox(ctx) {
  const pin = ctx.caps.npmPin
  const out = await execWhereSessionRuns(
    ctx,
    `agentproto --version 2>/dev/null | head -1; echo '---'; cat /opt/agentproto-pr/pkgs/BUNDLE.json 2>/dev/null | head -3 | tr -d '\\n'; echo; echo '---'; ${ctx.caps.versionCheck?.cmd ?? "true"} 2>/dev/null | tail -3`,
  )
  const [cli = "", bundle = "", harness = ""] = out.stdout.split("---").map((s) => s.trim())
  const commit = /"commit":\s*"([0-9a-f]+)"/.exec(bundle)?.[1] ?? null
  const harnessVersion = ctx.caps.versionCheck ? new RegExp(ctx.caps.versionCheck.parse).exec(harness)?.[1] ?? null : null
  return { sandboxId: ctx.box?.sandboxId ?? null, cliVersion: cli || null, bundleCommit: commit, harnessVersion, pin: pin ? `${pin.package}@${pin.version}` : null }
}

async function sessionCost(daemon, id) {
  try {
    const u = await daemon.call("session_usage", { sessionId: id })
    return u.costUsd ?? u.usage?.costUsd ?? u.totals?.costUsd ?? 0
  } catch {
    return 0
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const runId = Date.now().toString(36)
  const workRoot = mkdtempSync(join(process.env.CONFORMANCE_WORK_DIR ?? tmpdir(), "agentproto-conformance-"))
  const home = join(workRoot, "home")
  const npmCache = process.env.npm_config_cache ?? join(process.env.HOME ?? workRoot, ".npm")
  const cleanup = () => {
    if (!args.keepHome) rmSync(workRoot, { recursive: true, force: true })
  }
  process.on("exit", cleanup)
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(130))

  // The daemon env is built explicitly: only the credentials a lane names.
  const baseEnv = {
    PATH: process.env.PATH,
    npm_config_cache: npmCache,
    npm_config_update_notifier: "false",
    // Fresh per run, so a stored claude-max OAuth login (auth.json) can never
    // shadow the API key mastracodeLane injects. Created by mastracode itself.
    MASTRA_APP_DATA_DIR: mastracodeAppDataDir(runId),
    // The conformance turns exercise the chat model and transcript history.
    // MastraCode's background observer and title model make separate requests
    // with their own output budgets, outside the lane's model selection.
    MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY: "1",
    MASTRACODE_DISABLE_TITLE_GENERATION: "1",
    NODE_OPTIONS: `--import=data:text/javascript;base64,${readFileSync(new URL("./mastracode-openrouter-cap.mjs", import.meta.url)).toString("base64")}`,
    ...(process.env.CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN } : {}),
    ...(process.env.OPENCODE_GO_API_KEY ? { OPENCODE_GO_API_KEY: process.env.OPENCODE_GO_API_KEY } : {}),
    ...(process.env.OPENROUTER_API_KEY ? { OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY } : {}),
  }
  const prefix = join(home, ".npm-global")
  const localEnv = { ...baseEnv, HOME: home, npm_config_prefix: prefix, PATH: `${join(prefix, "bin")}:${baseEnv.PATH}` }
  mkdirSync(home, { recursive: true })

  let bundle = null
  const daemonEnv = { ...(args.placement === "local" ? localEnv : baseEnv) }
  if (args.placement === "e2b") {
    if (!process.env.E2B_API_KEY) throw new Error("--placement e2b needs E2B_API_KEY")
    const bundleDir = args.bundleDir ? resolve(args.bundleDir) : join(workRoot, "bundle")
    bundle = existsSync(join(bundleDir, BOX_UPLOAD.split("/").pop()))
      ? { tar: join(bundleDir, BOX_UPLOAD.split("/").pop()), manifest: JSON.parse(execFileSync("tar", ["-xOf", join(bundleDir, BOX_UPLOAD.split("/").pop()), "./BUNDLE.json"], { encoding: "utf8" })) }
      : buildBundle({ outDir: bundleDir, adapters: args.adapters.filter((a) => ["opencode", "claude-code", "mastracode"].includes(a)) })
    Object.assign(daemonEnv, { E2B_API_KEY: process.env.E2B_API_KEY, AGENTPROTO_SANDBOX_UPLOAD_ROOT: bundleDir })
  }

  const daemon = await startDaemon({ cli: args.cli, home, workspace: join(workRoot, "ws"), env: daemonEnv, log: process.env.CONFORMANCE_DAEMON_LOG ? (l) => console.error(`[daemon] ${l}`) : () => {} })
  const result = {
    contractVersion: CONTRACT_VERSION,
    placement: args.placement,
    startedAt: new Date().toISOString(),
    commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim(),
    ...(bundle ? { bundle: bundle.manifest } : {}),
    boxes: {},
    adapters: {},
    cells: [],
  }
  const allSessions = []
  try {
    // Phase 1 (cheap): resolve lanes concurrently (the opencode lane refreshes
    // its model catalog over the network) and, for local placement, install
    // each pin once into the run's own npm prefix. Installs stay serial so the
    // shared prefix has no concurrent npm writers.
    const lanes = await mapLimit(args.adapters, args.laneConcurrency, (slug) =>
      buildLane(slug, baseEnv).catch((error) => ({ adapter: slug, skip: `lane setup failed: ${firstErrorLine(error.message)}` })),
    )
    if (args.placement === "local") {
      for (const lane of lanes) {
        if (lane.skip || !args.scenarios.includes("C01")) continue
        const caps = manifestCapabilities(await loadHandle(lane.adapter))
        await execFileAsync("npm", ["i", "-g", "--no-audit", "--no-fund", `${caps.npmPin.package}@${caps.npmPin.version}`], { env: localEnv, timeout: 600_000 }).catch((e) => console.error(`[conformance] local install of ${lane.adapter} pin failed: ${firstErrorLine(e.stderr ?? e.message)}`))
      }
    }

    // Phase 2 (parallel): one lane per e2b box / isolated local cwd. Lanes
    // never share a session, a cwd or a box, so they can run together; the
    // concurrency cap defaults to 3 (the step-1 adapter count). A lane that
    // throws becomes a fail cell for every scenario it was meant to run,
    // instead of tearing down the lanes still in flight.
    const outcomes = await mapLimit(lanes, args.laneConcurrency, async (lane) => {
      try {
        return await runLane({ args, daemon, lane, env: baseEnv, localEnv, bundle, runId })
      } catch (error) {
        const reason = `lane crashed: ${firstErrorLine(error.message) ?? String(error)}`
        const ids = args.scenarios.filter((id) => RUN_ORDER.includes(id))
        return {
          cells: ids.map((id) => makeCell({ adapter: lane.adapter, scenario: id, status: "fail", error: reason })),
          record: { model: lane.model ?? null, altModel: lane.altModel ?? null, handshake: null, capabilityDiff: null },
          box: null,
          ctx: null,
        }
      }
    })

    // Aggregate in adapter order so the matrix and boxes stay deterministic
    // regardless of which lane finished first.
    for (let i = 0; i < lanes.length; i++) {
      const slug = lanes[i].adapter
      const { cells, record, box, ctx } = outcomes[i]
      result.cells.push(...cells)
      result.adapters[slug] = record
      if (ctx) {
        if (box) result.boxes[slug] = ctx.boxInfo ?? { sandboxId: box.sandboxId }
        let cost = 0
        for (const id of ctx.sessions) cost += await sessionCost(daemon, id)
        record.costUsd = cost
        // anchor last: it owns the box
        for (const id of [...ctx.sessions].reverse()) if (id !== ctx.anchor) await daemon.call("agent_kill", { sessionId: id }).catch(() => {})
        if (ctx.anchor) await daemon.call("agent_kill", { sessionId: ctx.anchor }).catch(() => {})
        allSessions.push(...ctx.sessions)
      }
    }
  } finally {
    await daemon.stop()
  }
  result.finishedAt = new Date().toISOString()
  result.totalCostUsd = Object.values(result.adapters).reduce((sum, a) => sum + (a.costUsd ?? 0), 0)
  const knownPath = join(REPO_ROOT, "scripts", "conformance", "known-failures.json")
  const known = existsSync(knownPath) ? readKnownFailures(JSON.parse(readFileSync(knownPath, "utf8"))) : []
  result.cells = applyKnownFailures(result.cells, known, result.placement)
  result.staleKnownFailures = known
    .filter((k) => result.cells.some((c) => c.adapter === k.adapter && c.scenario === k.scenario && c.status === "pass"))
    .map((k) => ({ adapter: k.adapter, scenario: k.scenario, issue: k.issue }))
  result.gate = { ...gateVerdict(result.cells, args.bumped), bumped: args.bumped }
  validateResult(result)
  writeFileSync(args.out, `${JSON.stringify(result, null, 2)}\n`)
  const md = renderMatrix(result)
  console.log(md)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md)
  process.exitCode = result.gate.ok ? 0 : 1
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : null
if (invoked === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`conformance: ${error instanceof Error ? error.stack : error}`)
    process.exitCode = 2
  })
}
