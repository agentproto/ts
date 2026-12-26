/**
 * Step-1 scenarios (T0, T1, T2) of the harness conformance suite. Contract:
 * scripts/conformance/contract.mjs. Every assertion reads what the daemon
 * exposes to a user: agent_* verbs, session_capabilities, and the session's
 * event records (`GET /sessions/:id/events`, the same records the UI reduces).
 * In-box facts (installed harness version, ACP handshake, files on disk) are
 * read with `sandbox_exec`, i.e. inside the box the session ran in.
 *
 * A scenario function returns `{ status, error?, reason?, evidence }`; it
 * throws only on runner bugs. `ctx` is built by run.mjs (see `Lane`).
 */

import { adapterPackage, BOX_PREFIX, REPO_ROOT } from "./bundle.mjs"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { promisify } from "node:util"
import { firstErrorLine, isQuota } from "./contract.mjs"

const execFileAsync = promisify(execFile)

/** C10 asks for 1..COUNT_TO in digits: long enough to stream across the
 *  transcript's 250 ms debounce, and hard for a model to garble. */
export const COUNT_TO = 150

/** Longest common subsequence length of two arrays. Pure. */
export function lcsLength(a, b) {
  let prev = new Array(b.length + 1).fill(0)
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array(b.length + 1).fill(0)
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
    prev = cur
  }
  return prev[b.length]
}

/**
 * Judge a streamed counting reply on what a HARNESS break changes (empty,
 * duplicated, truncated or reordered text), tolerating what a model slip
 * changes (a skipped number). Pure.
 */
export function judgeCounting(text, countTo = COUNT_TO) {
  const got = String(text ?? "").match(/\d+/g) ?? []
  const expected = Array.from({ length: countTo }, (_, i) => String(i + 1))
  if (got.length === 0) return "the turn completed with an EMPTY reply (no text reached the user)"
  const seen = new Map()
  for (let i = 0; i + 5 <= got.length; i++) {
    const gram = got.slice(i, i + 5).join(" ")
    if (seen.has(gram)) return `duplicated text: the run "${gram}" appears twice (positions ${seen.get(gram)} and ${i})`
    seen.set(gram, i)
  }
  if (got.length > countTo * 1.05) return `reply has ${got.length} numbers for ${countTo} asked (text repeated or re-emitted)`
  const ratio = lcsLength(got, expected) / countTo
  if (ratio < 0.95) return `reply covers ${(ratio * 100).toFixed(0)}% of 1..${countTo} in order (truncated or reordered): "${got.slice(0, 20).join(" ")} ..."`
  return null
}

/** Lowercase words only: punctuation, hyphens and line breaks become single spaces. Pure. */
export function normalizeWords(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}

/** Provider-agnostic model id comparison ("anthropic/claude-x" ~ "claude-x"). Pure. */
export function sameModel(a, b) {
  if (!a || !b) return false
  const tail = (m) => String(m).toLowerCase().split("/").pop().replace(/@.*$/, "")
  return tail(a) === tail(b)
}

/** Turn records into what a scenario asserts on. Pure. */
export function summarizeTurn(records) {
  const deltas = records.filter((r) => r.kind === "text-delta")
  const turnEnds = records.filter((r) => r.kind === "turn-end")
  const errors = records.filter((r) => r.kind === "error")
  const usage = records.filter((r) => r.kind === "usage_update" || r.kind === "usage_snapshot")
  const models = usage.map((r) => r.model).filter(Boolean)
  // Preserve stderr for retry classification. Put a structured provider error
  // before stderr progress messages, unless the protocol only has an exit code.
  const errorText = errors
    .map((e) => {
      const message = e.error?.message ?? e.message ?? JSON.stringify(e.error ?? e)
      const stderr = typeof e.error?.data?.stderr === "string" ? e.error.data.stderr : ""
      if (!stderr) return message
      if (/^(?:\w+ exited with code \d+|Unknown error)$/.test(message)) return `${stderr}\n${message}`
      return `Error: ${message}\n${stderr}`
    })
    .join("\n")
  return {
    text: deltas.map((d) => d.text ?? "").join(""),
    deltaCount: deltas.length,
    emptyDeltas: deltas.filter((d) => !d.text).length,
    turnEnds: turnEnds.map((t) => t.reason),
    errors: errorText,
    models,
    reportedModel: [...usage].reverse().find((r) => r.model && r.source !== "none")?.model ?? models.at(-1) ?? null,
    tokens: usage.reduce((max, r) => Math.max(max, r.used ?? 0, r.contextUsed ?? 0, (r.inputTokens ?? 0) + (r.outputTokens ?? 0)), 0),
    costUsd: usage.reduce((max, r) => Math.max(max, r.cost?.amount ?? 0, r.costUsd ?? 0), 0),
  }
}

const pass = (evidence = {}) => ({ status: "pass", evidence })
const fail = (error, evidence = {}) => {
  const raw = String(error ?? "")
  const first = firstErrorLine(raw) ?? raw
  // Keep the untruncated text only for classification: a transient retry
  // needs the JSON-RPC code/message that `firstErrorLine` drops (opencode
  // logs a stderr dump whose interesting line is not the first). It is never
  // written to the result cell, whose `error` stays the one summary line.
  return { status: "fail", error: first, ...(raw && raw !== first ? { rawError: raw } : {}), evidence }
}

// ── session plumbing ─────────────────────────────────────────────────────

/** Event records of a session (the transcript a user's UI renders). */
export async function sessionRecords(ctx, sessionId) {
  const url = new URL(`http://127.0.0.1:${ctx.daemon.port}/sessions/${encodeURIComponent(sessionId)}/events`)
  const headers = { Authorization: `Bearer ${ctx.daemon.token}` }
  const records = []
  let since = 0
  for (;;) {
    url.searchParams.set("since", String(since))
    const res = await fetch(url, { headers })
    if (res.status === 404) return records
    if (!res.ok) throw new Error(`GET /sessions/${sessionId}/events -> ${res.status}`)
    const { events, complete, nextSeq } = await res.json()
    records.push(...(events ?? []))
    if (complete !== false) return records
    if (!Number.isSafeInteger(nextSeq) || nextSeq <= since) {
      throw new Error(`GET /sessions/${sessionId}/events returned a non-advancing cursor`)
    }
    since = nextSeq
  }
}

/** Start a session for this lane. Returns { id, descriptor }. */
export async function startSession(ctx, { label, model = ctx.lane.model, posture, withoutModel = false, full = false, auth, contextProfile } = {}) {
  const args = {
    adapter: ctx.lane.adapter,
    label: `conf-${ctx.lane.adapter}-${label}-${ctx.runId}`,
    maxCostUsd: ctx.maxCostUsd,
    allowSharedCwd: true,
    ...(withoutModel || !model ? {} : { model }),
    ...(full ? { full: true } : {}),
    ...(posture ? { posture } : {}),
    ...(contextProfile ? { contextProfile } : {}),
    ...((auth ?? ctx.lane.auth) ? { auth: auth ?? ctx.lane.auth } : {}),
    ...ctx.placementArgs(),
  }
  const descriptor = await ctx.daemon.call("agent_start", args, { timeoutMs: 900_000 })
  const id = descriptor.id ?? descriptor.sessionId
  if (!id) throw new Error(`agent_start returned no session id: ${JSON.stringify(descriptor).slice(0, 300)}`)
  ctx.sessions.push(id)
  ctx.onSessionStarted?.(id, descriptor)
  return { id, descriptor }
}

/**
 * Send one prompt and wait for its turn to settle. Returns the records the
 * turn added and their summary. `settleTurns` > 1 waits for that many
 * turn-end records (a queued follow-up is its own turn).
 */
export async function promptTurn(ctx, sessionId, prompt, { timeoutMs = 240_000, settleTurns = 1, onFirstDelta, liveFrames = false } = {}) {
  const before = (await sessionRecords(ctx, sessionId)).length
  // The first live frame is the earliest point a user sees text (transcript
  // records are debounced), so interrupt/steer scenarios trigger on it.
  let fired = false
  let callbackError = null
  // The callback also runs from a live-frame listener nobody awaits: a throw
  // there (an interrupt that never settles) must fail the cell, not crash the
  // whole run with an unhandled rejection.
  const fire = async () => {
    if (fired || !onFirstDelta) return
    fired = true
    try {
      await onFirstDelta()
    } catch (err) {
      callbackError = err
    }
  }
  const live = liveFrames || onFirstDelta ? watchLiveFrames(ctx, sessionId, { onFrame: () => void fire() }) : null
  await ctx.daemon.call("agent_prompt", { sessionId, prompt })
  const turn = await waitTurns(ctx, sessionId, before, { timeoutMs, settleTurns, onFirstDelta: fire })
  if (live) turn.liveFrames = await live.stop()
  if (callbackError) turn.callbackError = firstErrorLine(String(callbackError?.message ?? callbackError))
  if (turn.timedOut) {
    // A turn that never ended keeps its session busy: every later scenario
    // queued on that same session would wait behind it and time out too (a
    // stalled C10 turned C20 and C24 into "0 text deltas" failures). Stop the
    // session so one stalled turn fails one scenario, not the rest of the
    // lane, and drop it from the shared state so the next scenario starts a
    // fresh one instead of reusing a wedged session. The already-computed
    // turn stays cached: C11/C12/C13 still report the same timeout.
    await ctx.daemon.call("agent_kill", { sessionId }).catch(() => {})
    turn.sessionKilledAfterTimeout = true
    if (ctx.shared.main?.id === sessionId) ctx.shared.main = undefined
  }
  return turn
}

/**
 * Count the live output frames a user's terminal view receives
 * (`GET /sessions/:id/stream`, one SSE frame per chunk the session writes).
 * The transcript records cannot show streaming: they merge text deltas
 * behind a 250 ms trailing debounce. Returns null when the session exposes
 * no live stream.
 */
export function watchLiveFrames(ctx, sessionId, { onFrame } = {}) {
  const controller = new AbortController()
  let frames = 0
  let available = false
  const done = (async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${ctx.daemon.port}/sessions/${encodeURIComponent(sessionId)}/stream`, {
        headers: { Authorization: `Bearer ${ctx.daemon.token}` },
        signal: controller.signal,
      })
      if (!res.ok || !res.body) return
      available = true
      const decoder = new TextDecoder()
      for await (const chunk of res.body) {
        for (const line of decoder.decode(chunk, { stream: true }).split("\n")) {
          if (!line.startsWith("data: ")) continue
          try {
            if (/\S/.test(JSON.parse(line.slice(6)).line ?? "")) {
              frames++
              onFrame?.()
            }
          } catch {
            // partial frame
          }
        }
      }
    } catch {
      // aborted
    }
  })()
  return {
    async stop() {
      controller.abort()
      await done
      return available ? frames : null
    },
  }
}

export async function waitTurns(ctx, sessionId, fromIndex, { timeoutMs = 240_000, settleTurns = 1, onFirstDelta } = {}) {
  const deadline = Date.now() + timeoutMs
  let firstDeltaSeen = false
  for (;;) {
    const all = await sessionRecords(ctx, sessionId)
    const records = all.slice(fromIndex)
    if (!firstDeltaSeen && onFirstDelta && records.some((r) => r.kind === "text-delta")) {
      firstDeltaSeen = true
      await onFirstDelta()
    }
    const ends = records.filter((r) => r.kind === "turn-end").length
    if (ends >= settleTurns) {
      await sleep(300) // trailing usage_snapshot lands right after the turn-end
      const settled = (await sessionRecords(ctx, sessionId)).slice(fromIndex)
      return { records: settled, ...summarizeTurn(settled), timedOut: false }
    }
    if (Date.now() > deadline) return { records, ...summarizeTurn(records), timedOut: true }
    await sleep(750)
  }
}

/** Run a command where the session runs (box via sandbox_exec, else locally). */
export async function execWhereSessionRuns(ctx, command, { timeoutMs = 180_000 } = {}) {
  if (ctx.box) {
    const r = await ctx.daemon.call(
      "sandbox_exec",
      { provider: ctx.box.provider, sandboxId: ctx.box.sandboxId, command, timeoutMs },
      { timeoutMs: timeoutMs + 60_000 },
    )
    return { exitCode: r.exitCode ?? r.code ?? (r.ok === false ? 1 : 0), stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
  }
  try {
    const { stdout, stderr } = await execFileAsync("bash", ["-lc", command], { env: ctx.localEnv, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 })
    return { exitCode: 0, stdout, stderr }
  } catch (error) {
    return { exitCode: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? String(error.message) }
  }
}

// ── T0 boot ──────────────────────────────────────────────────────────────

export async function c01Install(ctx) {
  const { npmPin, versionCheck } = ctx.caps
  const out = await execWhereSessionRuns(ctx, versionCheck.cmd)
  const text = `${out.stdout}\n${out.stderr}`
  const match = new RegExp(versionCheck.parse).exec(text)
  const evidence = { cmd: versionCheck.cmd, pin: `${npmPin.package}@${npmPin.version}`, output: text.trim().slice(0, 400) }
  if (out.exitCode !== 0 && !match) return fail(`version_check failed (exit ${out.exitCode}): ${text.trim()}`, evidence)
  if (!match) return fail(`version_check output has no version: ${text.trim()}`, evidence)
  if (match[1] !== npmPin.version) return fail(`installed ${npmPin.package} ${match[1]}, pinned ${npmPin.version}`, evidence)
  return pass({ ...evidence, installed: match[1] })
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "agentproto-conformance", version: "1" } },
}

/** Node script (run where the session runs): spawn the harness, send one
 *  initialize, print the response line, kill the harness, exit. */
export const HANDSHAKE_SCRIPT = `
import { spawn } from "node:child_process"
const [cmd, ...args] = JSON.parse(process.argv[2])
const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "ignore"] })
let buf = ""
const done = (code) => { try { child.kill("SIGKILL") } catch {} process.exit(code) }
child.stdout.on("data", (d) => {
  buf += d
  for (const line of buf.split(String.fromCharCode(10))) if (line.includes('"id":1')) { console.log(line); done(0) }
})
child.on("exit", (code) => { console.log("HANDSHAKE_EXIT " + code); done(1) })
child.stdin.write(JSON.stringify(${JSON.stringify(INITIALIZE)}) + String.fromCharCode(10))
setTimeout(() => { console.log("HANDSHAKE_TIMEOUT"); done(1) }, 120000)
`

/** argv of the harness spawn (bin + bin_args), optionally at another pin version. Pure. */
export function handshakeArgv(handle, { versionOverride } = {}) {
  let args = [handle.bin, ...(handle.bin_args ?? [])]
  if (versionOverride && handle.bin === "npx") {
    args = args.map((a) => (!a.startsWith("-") && /@\d+\.\d+\.\d+/.test(a) ? a.replace(/@\d+\.\d+\.\d+\S*$/, `@${versionOverride}`) : a))
  }
  return args
}

/** Shell command running HANDSHAKE_SCRIPT (written to `scriptPath`). Pure. */
export function handshakeCommand(handle, { versionOverride, scriptPath = "/tmp/conformance-handshake.mjs" } = {}) {
  const argv = JSON.stringify(handshakeArgv(handle, { versionOverride })).replace(/'/g, `'\\''`)
  return `node ${scriptPath} '${argv}'`
}

/** Resolve checkout-local adapter entry points against the PR bundle in E2B. */
export function boxHandshakeHandle(handle, adapter, root = REPO_ROOT) {
  const source = join(root, "adapters", adapter) + "/"
  const installed = join(BOX_PREFIX, "node_modules", adapterPackage(adapter))
  return {
    ...handle,
    bin_args: handle.bin_args?.map((arg) =>
      arg.startsWith(source) ? join(installed, arg.slice(source.length)) : arg),
  }
}

async function runHandshake(ctx, opts = {}) {
  if (ctx.box) {
    const handle = boxHandshakeHandle(ctx.handle, ctx.lane.adapter)
    const r = await ctx.daemon.call(
      "sandbox_exec",
      { provider: ctx.box.provider, sandboxId: ctx.box.sandboxId, command: handshakeCommand(handle, opts), files: [{ path: "/tmp/conformance-handshake.mjs", content: HANDSHAKE_SCRIPT }], timeoutMs: 150_000 },
      { timeoutMs: 210_000 },
    )
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.exitCode ?? 0 }
  }
  const { writeFileSync } = await import("node:fs")
  const scriptPath = join(ctx.localEnv.HOME, "conformance-handshake.mjs")
  writeFileSync(scriptPath, HANDSHAKE_SCRIPT)
  return execWhereSessionRuns(ctx, handshakeCommand(ctx.handle, { ...opts, scriptPath }), { timeoutMs: 150_000 })
}

export function parseHandshake(stdout) {
  const line = String(stdout ?? "").split("\n").find((l) => l.includes('"id":1'))
  if (!line) return null
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

/** Shallow capability diff of two initialize results. Pure. */
export function diffHandshakes(base, head) {
  const pick = (h) => ({
    protocolVersion: h?.result?.protocolVersion,
    agentCapabilities: h?.result?.agentCapabilities,
    authMethods: (h?.result?.authMethods ?? []).map((m) => m.id),
  })
  const a = pick(base)
  const b = pick(head)
  const changes = {}
  const walk = (x, y, path) => {
    if (JSON.stringify(x) === JSON.stringify(y)) return
    if (x && y && typeof x === "object" && typeof y === "object" && !Array.isArray(x) && !Array.isArray(y)) {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], path ? `${path}.${k}` : k)
      return
    }
    changes[path] = { from: x ?? null, to: y ?? null }
  }
  walk(a, b, "")
  return changes
}

export async function c02Handshake(ctx) {
  const out = await runHandshake(ctx)
  const response = parseHandshake(out.stdout)
  if (!response) return fail(`no initialize response from ${ctx.handle.bin} ${(ctx.handle.bin_args ?? []).join(" ")}: ${out.stderr || out.stdout || `exit ${out.exitCode}`}`)
  if (response.error) return fail(`initialize error: ${JSON.stringify(response.error)}`)
  const result = response.result ?? {}
  ctx.record.handshake = result
  const evidence = { protocolVersion: result.protocolVersion, agentInfo: result.agentInfo ?? null, loadSession: result.agentCapabilities?.loadSession ?? null }
  if (typeof result.protocolVersion !== "number") return fail("initialize result has no protocolVersion", evidence)
  const pinned = ctx.caps.npmPin?.version
  if (pinned && result.agentInfo?.version && result.agentInfo.version !== pinned) {
    return fail(`the harness that answered is ${result.agentInfo.version}, pinned ${pinned}`, evidence)
  }
  if (ctx.baseVersion && ctx.baseVersion !== pinned) {
    const base = parseHandshake((await runHandshake(ctx, { versionOverride: ctx.baseVersion })).stdout)
    ctx.record.capabilityDiff = { from: ctx.baseVersion, to: pinned, changes: base ? diffHandshakes(base, response) : { error: "base handshake failed" } }
  }
  return pass(evidence)
}

/**
 * Script run INSIDE a box: asks the box's own daemon (where the harness's MCP
 * connections land) for every agent-cli session's capabilities and output.
 */
export const BOX_DAEMON_PROBE = `
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
const require = createRequire("/opt/agentproto-pr/node_modules/@agentproto/cli/package.json")
const { Client } = await import(require.resolve("@modelcontextprotocol/sdk/client/index.js"))
const { StreamableHTTPClientTransport } = await import(require.resolve("@modelcontextprotocol/sdk/client/streamableHttp.js"))
const tokenOf = (path) => { try { const t = JSON.parse(readFileSync(path, "utf8")).token; return typeof t === "string" && t ? t : undefined } catch { return undefined } }
// The box daemon's own registry entry first; the home's runtime.json is the fallback of an older daemon.
const token = tokenOf("/home/user/.agentproto/daemons/18790.json") ?? tokenOf("/home/user/.agentproto/runtime.json")
if (!token) throw new Error("no bearer token for the box daemon (registry entry or runtime.json)")
const client = new Client({ name: "conformance-box-probe", version: "1" }, { capabilities: {} })
await client.connect(new StreamableHTTPClientTransport(new URL("http://127.0.0.1:18790/mcp"), { requestInit: { headers: { Authorization: "Bearer " + token } } }))
const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); const t = r.content?.[0]?.text; try { return JSON.parse(t) } catch { return t } }
const listed = await call("session_list", {})
const rows = Array.isArray(listed) ? listed : listed.sessions ?? []
const out = []
for (const row of rows) {
  const id = row.id ?? row.sessionId
  if (!id) continue
  const caps = await call("session_capabilities", { sessionId: id }).catch((e) => ({ error: String(e) }))
  const output = await call("agent_output", { sessionId: id, clean: true }).catch(() => "")
  const text = typeof output === "string" ? output : JSON.stringify(output)
  out.push({
    id,
    label: row.label ?? null,
    adapter: row.adapterSlug ?? row.adapter ?? null,
    status: row.status ?? null,
    endedReason: row.endedReason ?? null,
    error: row.error ?? row.lastError ?? null,
    startedAt: row.startedAt ?? null,
    resumedFrom: row.resumedFrom ?? null,
    continuedFrom: row.continuedFrom ?? null,
    continuedTo: row.continuedTo ?? null,
    tail: text.split(String.fromCharCode(10)).filter((l) => l.trim()).slice(-15).join(String.fromCharCode(10)).slice(-1500),
    mcpServers: (caps?.mcpServers ?? []).map((m) => ({ name: m.name, status: m.status, toolCount: m.toolCount, ref: m.ref })),
    output: text.split(String.fromCharCode(10)).filter((l) => /mcp/i.test(l)).slice(-20).join(String.fromCharCode(10)).slice(-3000),
  })
}
const { execSync } = await import("node:child_process")
let harnessLog = ""
try {
  harnessLog = execSync("grep -rh 'Ignoring MCP config entry' /home/user/.local/share/opencode/log /root/.local/share/opencode/log 2>/dev/null | tail -5", { encoding: "utf8" })
} catch {}
console.log("BOXPROBE " + JSON.stringify({ sessions: out, harnessLog: harnessLog.slice(-2000) }))
await client.close()
`

/** The box daemon's view of its sessions (box placements only). */
export async function boxDaemonSessions(ctx) {
  const r = await ctx.daemon.call(
    "sandbox_exec",
    { provider: ctx.box.provider, sandboxId: ctx.box.sandboxId, command: "node /tmp/conformance-box-probe.mjs", files: [{ path: "/tmp/conformance-box-probe.mjs", content: BOX_DAEMON_PROBE }], timeoutMs: 60_000 },
    { timeoutMs: 120_000 },
  )
  const line = String(r.stdout ?? "").split("\n").find((l) => l.startsWith("BOXPROBE "))
  if (!line) throw new Error(`box daemon probe failed: ${firstErrorLine(`${r.stderr ?? ""}\n${r.stdout ?? ""}`)}`)
  const probe = JSON.parse(line.slice("BOXPROBE ".length))
  ctx.shared.boxHarnessLog = probe.harnessLog
  return probe.sessions
}

/** One session's view of its agentproto mount, from the daemon hosting the harness. */
async function mountView(ctx, session) {
  if (ctx.box) {
    const sessions = await boxDaemonSessions(ctx)
    const row = sessions.find((x) => x.label === session.descriptor.label)
    if (!row) return { missing: `the box daemon has no session labelled ${session.descriptor.label}` }
    // the harness's own log in the box (stderr may not reach agent_output)
    return { mcpServers: row.mcpServers ?? [], output: `${row.output ?? ""}\n${ctx.shared.boxHarnessLog ?? ""}` }
  }
  const caps = await ctx.daemon.call("session_capabilities", { sessionId: session.id })
  const output = await ctx.daemon.call("agent_output", { sessionId: session.id, clean: true }).catch(() => "")
  return { mcpServers: caps.mcpServers ?? [], output: typeof output === "string" ? output : JSON.stringify(output) }
}

function judgeMount(view, { mustBeListed }) {
  if (view.missing) return view.missing
  const mount = view.mcpServers.find((m) => m.name === "agentproto")
  const ignored = /Ignoring MCP config entry[^"\\\n]*/i.exec(view.output)?.[0] ?? null
  if (!mount) return "no agentproto MCP mount on the session"
  if (mustBeListed && mount.status !== "listed") return `agentproto MCP mount status is "${mount.status}" (the harness never listed the daemon's tools)`
  if (mount.status === "listed" && mount.toolCount === 0) return "agentproto MCP mount listed 0 tools"
  if (ignored) return `the harness ignored an MCP config entry: ${ignored}`
  return null
}

/**
 * C03: the daemon hosting the harness (the box's own daemon in a sandbox)
 * must see the harness list its agentproto mount, in the default context
 * profile (after the T1 turn) and in the `lean` profile (zero model calls:
 * the harness lists MCP tools when the session starts), and the harness must
 * not log that it ignored an MCP config entry.
 */
export async function c03McpMount(ctx) {
  const s = ctx.shared.main
  if (!s?.turned) return { status: "skipped", reason: "the T1 session never completed a turn" }
  const evidence = {}
  const main = await mountView(ctx, s)
  evidence.default = { mount: main.mcpServers?.find((m) => m.name === "agentproto") ?? null }
  const wrong = judgeMount(main, { mustBeListed: true })
  if (wrong) return fail(`default profile: ${wrong}`, evidence)
  if (ctx.handle.modes?.some((m) => m.id === "lean")) {
    const lean = await startSession(ctx, { label: "lean", contextProfile: "lean" })
    let view
    for (let i = 0; i < 20; i++) {
      await sleep(3000)
      view = await mountView(ctx, lean)
      if (view.missing || view.mcpServers.find((m) => m.name === "agentproto")?.status === "listed" || /Ignoring MCP config entry/i.test(view.output)) break
    }
    await ctx.daemon.call("agent_kill", { sessionId: lean.id }).catch(() => {})
    evidence.lean = { mount: view.mcpServers?.find((m) => m.name === "agentproto") ?? null, ignored: /Ignoring MCP config entry[^\n]*/i.exec(view.output ?? "")?.[0] ?? null }
    const leanWrong = judgeMount(view, { mustBeListed: false })
    if (leanWrong) return fail(`lean profile: ${leanWrong}`, evidence)
  }
  return pass(evidence)
}

// ── T1 one turn ──────────────────────────────────────────────────────────

const COUNT_PROMPT = `Count from 1 to ${COUNT_TO} in digits, separated by single spaces, on one line. Output only the numbers, nothing else.`

/** The shared T1 turn (C10, C11, C12, C13 assert on it). */
async function mainTurn(ctx) {
  if (ctx.shared.mainTurn) return ctx.shared.mainTurn
  if (!ctx.shared.main) ctx.shared.main = await startSession(ctx, { label: "main" })
  const turn = await promptTurn(ctx, ctx.shared.main.id, COUNT_PROMPT, { liveFrames: true })
  if (turn.turnEnds.includes("completed")) ctx.shared.main.turned = true
  ctx.shared.mainTurn = turn
  return turn
}

export function turnFailure(turn) {
  if (turn.timedOut) return `no turn-end within the timeout (${turn.deltaCount} text deltas so far)`
  if (turn.errors) return turn.errors
  if (!turn.turnEnds.includes("completed")) return `turn ended ${turn.turnEnds.join(",") || "never"}`
  return null
}

export async function c10Streaming(ctx) {
  const turn = await mainTurn(ctx)
  const broken = turnFailure(turn)
  const evidence = { liveFrames: turn.liveFrames ?? null, transcriptDeltas: turn.deltaCount, emptyDeltas: turn.emptyDeltas, text: turn.text.slice(0, 400) }
  if (broken) return fail(broken, evidence)
  const wrong = judgeCounting(turn.text)
  if (wrong) return fail(wrong, evidence)
  if (turn.emptyDeltas > 0) return fail(`${turn.emptyDeltas} empty text-delta record(s)`, evidence)
  // Streaming is judged on the live channel; the transcript merges deltas.
  if (turn.liveFrames !== null && turn.liveFrames !== undefined) {
    if (turn.liveFrames < 2) return fail(`the reply reached the live view in ${turn.liveFrames} frame(s), not streamed`, evidence)
  } else if (turn.deltaCount < 2) {
    evidence.streaming = "no live stream for this session; the transcript shows one merged record"
  }
  return pass(evidence)
}

export async function c11TurnEnd(ctx) {
  const turn = await mainTurn(ctx)
  const evidence = {
    turnEnds: turn.turnEnds,
    turnEndSequences: turn.records.filter((record) => record.kind === "turn-end").map((record) => record.seq),
  }
  if (turn.timedOut) return fail("no turn-end within the timeout", evidence)
  if (turn.turnEnds.length !== 1) return fail(`${turn.turnEnds.length} turn-end records for one prompt (${turn.turnEnds.join(",")})`, evidence)
  if (turn.turnEnds[0] !== "completed") return fail(turn.errors || `turn ended "${turn.turnEnds[0]}"`, evidence)
  return pass(evidence)
}

/**
 * What a start answer says about a default model that gave way: which model was
 * declared, why it was not applied, which one runs. The cause is read from the
 * structured `modelApplyRejection` when the record has it, else from the
 * warning. Null without a warning that names both models. Pure.
 */
export function readFallback(descriptor) {
  for (const warning of Array.isArray(descriptor?.warnings) ? descriptor.warnings : []) {
    const m = /^\[model\] requested "([^"]+)" was not applied by the adapter \((.*)\); the session is running "([^"]+)"\.$/s.exec(String(warning))
    if (!m) continue
    const { requested, reason } = descriptor.modelApplyRejection ?? { requested: m[1], reason: m[2] }
    return { warning, named: m[1], requested, reason, running: m[3] }
  }
  return null
}

/**
 * Judge a completed turn of a session started without a model. Two outcomes
 * pass: the declared default ran, or the harness's own model ran and the session
 * said so. The second one needs all of: a warning naming the declared and the
 * running model; the turn reported the model the session recorded; the declared
 * model does not exist here ("model not found", not a rate limit or a transport
 * error). Anything short of that is the silent vendor default. Ids and cause
 * are compared exactly, not with `sameModel`: "a/x" running as "b/x" is another
 * provider, and an unknown wording must be looked at before it is trusted. Pure.
 */
export function judgeDefaultTurn({ declared, reported, descriptor }) {
  if (!reported) return { error: `a model-less spawn completed a turn without reporting its model (declared default ${declared})` }
  if (sameModel(reported, declared)) return {}
  const fallback = readFallback(descriptor)
  const recorded = descriptor?.activeModel ?? descriptor?.model
  const notServed = [`model not found: ${declared}`, `Invalid params: model not found: ${declared}`]
  const named =
    declared &&
    fallback?.named === declared &&
    fallback.requested === declared &&
    fallback.running === recorded &&
    reported === recorded &&
    notServed.includes(fallback.reason)
  if (!named) return { error: `a model-less spawn ran ${reported}, not the declared default ${declared} (a silent vendor default)` }
  return { fallback: { declared, ran: reported, warning: fallback.warning } }
}

export async function c12Model(ctx) {
  const turn = await mainTurn(ctx)
  const broken = turnFailure(turn)
  if (broken) return fail(broken)
  const requested = ctx.lane.model
  const ran = turn.reportedModel
  const evidence = { requested, ran, reportedModels: [...new Set(turn.models)] }
  if (!ran) return fail("no model reported for the turn (usage records carry none)", evidence)
  if (!sameModel(ran, requested)) return fail(`requested ${requested} but ${ran} ran`, evidence)
  // A model-less spawn must run the manifest's declared default, refuse
  // clearly (e.g. no credential for the default's provider on this lane), or
  // say that the declared model does not exist here and name the one it runs.
  // What the HARNESS reports as having run decides, not the daemon's own
  // descriptor (which merely echoes the default it assumes).
  const defaultModel = ctx.caps.defaultModel
  evidence.defaultDeclared = defaultModel
  let bare
  try {
    bare = await startSession(ctx, { label: "default-model", withoutModel: true, full: true })
  } catch (error) {
    const message = error.message
    // The model guard can refuse before the first turn when the lane cannot
    // access the declared model (e.g. anonymous OpenCode Zen with an Anthropic default).
    if (defaultModel && message.includes(
      `refusing to start on the default model — the requested model ${JSON.stringify(defaultModel)} was not applied (Invalid params: model not found: ${defaultModel})`,
    )) {
      return pass({ ...evidence, defaultRefusal: firstErrorLine(message) })
    }
    return fail(message, evidence)
  }
  const t = await promptTurn(ctx, bare.id, "Reply with only the word OK.", { timeoutMs: 90_000 })
  await ctx.daemon.call("agent_kill", { sessionId: bare.id }).catch(() => {})
  evidence.defaultRan = t.reportedModel
  evidence.defaultTurn = t.turnEnds
  if (t.turnEnds.includes("completed")) {
    const { error, fallback } = judgeDefaultTurn({ declared: defaultModel, reported: t.reportedModel, descriptor: bare.descriptor })
    if (error) return fail(error, evidence)
    if (!fallback) return pass(evidence)
    return {
      ...pass({ ...evidence, defaultFallback: fallback }),
      reason: `named fallback: declared ${fallback.declared}, ran ${fallback.ran}; warning: ${fallback.warning}`,
    }
  }
  if (t.timedOut) {
    evidence.records = t.records.length
    return fail(`a model-less spawn never ended its turn (${t.records.length} records in 90s, ${t.tokens} tokens; declared default ${ctx.caps.defaultModel}, the harness ran its own)`, evidence)
  }
  evidence.defaultRefusal = firstErrorLine(t.errors)
  if (!t.errors) return fail(`a model-less turn ended "${t.turnEnds.join(",")}" with no message`, evidence)
  const other = refusalForOtherProvider(t.errors, ctx.caps.defaultModel)
  if (other) return fail(`a model-less spawn tried ${other}, not the declared default ${ctx.caps.defaultModel}: ${firstErrorLine(t.errors)}`, evidence)
  return pass(evidence)
}

const PROVIDER_WORDS = {
  anthropic: /\b(anthropic|claude)/i,
  openai: /\b(openai|gpt-|codex)/i,
  google: /\b(google|gemini)/i,
  openrouter: /\bopenrouter/i,
  opencode: /\bopencode\//i,
}

/** Provider of a model id ("anthropic/x", "claude-x", "gpt-x"). Pure. */
export function providerOf(model) {
  const id = String(model ?? "")
  if (id.includes("/")) return id.split("/")[0]
  for (const [provider, re] of Object.entries(PROVIDER_WORDS)) if (re.test(id)) return provider
  return null
}

/** A refusal naming ANOTHER provider than the declared default's: the
 *  harness tried its own vendor default. Returns that provider or null. Pure. */
export function refusalForOtherProvider(errorText, defaultModel) {
  const own = providerOf(defaultModel)
  if (!own) return null
  for (const [provider, re] of Object.entries(PROVIDER_WORDS)) {
    if (provider !== own && re.test(errorText) && !PROVIDER_WORDS[own]?.test(errorText)) return provider
  }
  return null
}

export async function c13Usage(ctx) {
  const turn = await mainTurn(ctx)
  const broken = turnFailure(turn)
  if (broken) return fail(broken)
  const evidence = { tokens: turn.tokens, costUsd: turn.costUsd }
  if (!(turn.tokens > 0) && !(turn.costUsd > 0)) return fail("the turn reported neither tokens nor cost", evidence)
  return pass(evidence)
}

const AUTH_ERROR = /(401|403|unauthori[sz]ed|authenticat|invalid.{0,20}(api.?key|key|token|credential)|api.?key|permission denied|forbidden|credential|user not found)/i

export async function c14BadCredential(ctx) {
  if (!ctx.lane.badAuth) return { status: "skipped", reason: "no way to inject a per-session wrong credential for this lane" }
  const started = Date.now()
  let session
  try {
    session = await startSession(ctx, { label: "bad-key", ...ctx.lane.badAuth })
  } catch (error) {
    const line = firstErrorLine(error.message)
    return AUTH_ERROR.test(line) ? pass({ refusedAtSpawn: line }) : fail(`spawn failed without an auth classification: ${line}`)
  }
  const turn = await promptTurn(ctx, session.id, "Reply with only the word OK.", { timeoutMs: 150_000 })
  await ctx.daemon.call("agent_kill", { sessionId: session.id }).catch(() => {})
  const evidence = { turnEnds: turn.turnEnds, error: firstErrorLine(turn.errors), seconds: Math.round((Date.now() - started) / 1000) }
  if (turn.timedOut) return fail("a wrong key hung the turn (no turn-end within 150s)", evidence)
  if (turn.turnEnds.includes("completed") && !turn.errors) return fail("the turn completed with a wrong key", evidence)
  if (!turn.errors) return fail(`turn ended "${turn.turnEnds.join(",")}" with no error message`, evidence)
  if (!AUTH_ERROR.test(turn.errors)) return fail(`error is not classified as an auth failure: ${turn.errors}`, evidence)
  return pass(evidence)
}

// ── T2 session ───────────────────────────────────────────────────────────

const word = (prefix) => `${prefix}-${Math.floor(100 + Math.random() * 899)}`

async function mainSession(ctx) {
  if (!ctx.shared.main) ctx.shared.main = await startSession(ctx, { label: "main" })
  return ctx.shared.main
}

export async function c20Memory(ctx) {
  const s = await mainSession(ctx)
  const secret = word("ZEBRA")
  ctx.shared.secret = secret
  const t1 = await promptTurn(ctx, s.id, `Remember this reference tag: ${secret}. Reply with only OK.`)
  if (turnFailure(t1)) return fail(turnFailure(t1))
  const t2 = await promptTurn(ctx, s.id, "What was the reference tag? Reply with only the tag.")
  if (turnFailure(t2)) return fail(turnFailure(t2))
  const evidence = {
    secret,
    reply: t2.text.trim().slice(0, 120),
    turnEndSequences: [...t1.records, ...t2.records].filter((record) => record.kind === "turn-end").map((record) => record.seq),
  }
  if (!t2.text.includes(secret)) return fail(`turn 2 did not recall ${secret}: "${t2.text.trim().slice(0, 120)}"`, evidence)
  ctx.shared.memoryOk = true
  return pass(evidence)
}

const LONG_PROMPT = "Count from 1 to 1000 in digits, one number per line. Output only the numbers."

export async function c21Interrupt(ctx) {
  // Each attempt has its own session: an interrupt that wedges the harness
  // must fail C21, not every T2 cell that runs after it on the shared session.
  // One retry on a fresh session, only for a verdict that can be a lost race
  // (see `interruptRetryable`): a durable defect fails both attempts.
  let outcome
  for (let attempt = 1; attempt <= 2; attempt++) {
    // A distinct label per attempt: the daemon dedupes a spawn on label + cwd
    // and would hand back the session the previous attempt just killed.
    const s = await startSession(ctx, { label: attempt === 1 ? "interrupt" : `interrupt-retry${attempt}` })
    try {
      outcome = await interruptOn(ctx, s)
    } finally {
      await ctx.daemon.call("agent_kill", { sessionId: s.id }).catch(() => {})
    }
    if (outcome.status !== "fail" || !outcome.retryable) break
    outcome.evidence = { ...outcome.evidence, attempts: attempt }
  }
  const { retryable: _retryable, ...rest } = outcome
  return rest
}

/**
 * Whether an interrupted turn's end reason may be a lost race rather than a
 * real defect: the model finished before the interrupt landed ("completed"),
 * or the harness reported a transient upstream error ("error").
 */
export function interruptRetryable(reason, errors) {
  if (reason === "completed") return true
  return reason === "error" && !isQuota(errors)
}

async function interruptOn(ctx, s) {
  let interruptedAt = null
  const turn = await promptTurn(ctx, s.id, LONG_PROMPT, {
    timeoutMs: 180_000,
    onFirstDelta: async () => {
      interruptedAt = Date.now()
      await ctx.daemon.call("agent_interrupt", { sessionId: s.id })
    },
  })
  const evidence = { turnEnds: turn.turnEnds, interruptedAfterFirstDelta: interruptedAt !== null }
  // An exhausted free quota is not an interrupt defect: skip, as every other cell does.
  if (isQuota(turn.errors)) return { status: "skipped", reason: `free quota: ${firstErrorLine(turn.errors)}`, evidence }
  if (interruptedAt === null) return fail(turnFailure(turn) ?? "the turn streamed no text to interrupt", evidence)
  if (turn.callbackError) return fail(`agent_interrupt failed, the turn was not cancelled: ${turn.callbackError}`, evidence)
  if (turn.timedOut) return fail("no turn-end after agent_interrupt", evidence)
  const reason = turn.turnEnds.at(-1)
  evidence.stoppedInMs = turn.records.find((r) => r.kind === "turn-end") ? Date.parse(turn.records.find((r) => r.kind === "turn-end").ts) - interruptedAt : null
  if (!["cancelled", "interrupted"].includes(reason)) {
    return { ...fail(`interrupted turn ended "${reason}", not cancelled`, evidence), retryable: interruptRetryable(reason, turn.errors) }
  }
  const next = await promptTurn(ctx, s.id, "Reply with only the word READY.")
  evidence.nextReply = next.text.trim().slice(0, 60)
  if (isQuota(next.errors)) return { status: "skipped", reason: `free quota: ${firstErrorLine(next.errors)}`, evidence }
  if (turnFailure(next)) return fail(`the prompt after the interrupt failed: ${turnFailure(next)}`, evidence)
  if (!/READY/.test(next.text)) return fail(`the prompt after the interrupt answered "${next.text.trim().slice(0, 60)}"`, evidence)
  return pass(evidence)
}

export async function c22Steering(ctx) {
  const s = await mainSession(ctx)
  const marker = word("ORCA")
  const steering = ctx.caps.runtime?.steering === true
  const before = (await sessionRecords(ctx, s.id)).length
  let sent = false
  const live = watchLiveFrames(ctx, s.id, {
    onFrame: () => {
      if (sent) return
      sent = true
      void ctx.daemon.call("agent_prompt", { sessionId: s.id, prompt: `Also write the word ${marker} at the very end of your reply.` }).catch(() => {})
    },
  })
  await ctx.daemon.call("agent_prompt", { sessionId: s.id, prompt: "Write the English words for the numbers from one to sixty, separated by spaces. Output only the words." })
  const deadline = Date.now() + 240_000
  let turn
  for (;;) {
    const records = (await sessionRecords(ctx, s.id)).slice(before)
    if (!sent && records.some((r) => r.kind === "text-delta")) {
      sent = true
      await ctx.daemon.call("agent_prompt", { sessionId: s.id, prompt: `Also write the word ${marker} at the very end of your reply.` })
    }
    const summary = summarizeTurn(records)
    const doneTurns = summary.turnEnds.length
    if (sent && (summary.text.includes(marker) ? doneTurns >= 1 : doneTurns >= 2)) {
      await sleep(500)
      turn = summarizeTurn((await sessionRecords(ctx, s.id)).slice(before))
      break
    }
    if (Date.now() > deadline) {
      turn = { ...summary, timedOut: true }
      break
    }
    await sleep(750)
  }
  await live.stop()
  return steeringVerdict(turn, { sent, marker, declaredSteering: steering })
}

/**
 * C22's verdict from a settled steering window. Pure.
 *
 * The contract is "agent_prompt during a turn is steered or queued as the
 * session declares, AND is answered". Once the follow-up is answered, an
 * error record from an incidental turn in the same window did NOT prevent
 * delivery — e.g. opencode's free model returned JSON-RPC -32603 "Internal
 * error" on the earlier turn, the daemon fell back to the queue, and the
 * marker still arrived. Keep that error as evidence but pass; only fail when
 * the answer is actually missing (the real #3125 "follow-up was not
 * answered" case, whose timeout message the known-failures entry matches).
 */
export function steeringVerdict(turn, { sent, marker, declaredSteering }) {
  const evidence = { declaredSteering, turnEnds: turn.turnEnds, marker, answered: turn.text.includes(marker) }
  if (!sent) return fail("the first turn streamed no text, nothing to steer into", evidence)
  if (turn.timedOut) return fail(`the follow-up was not answered within 240s (turn ends: ${turn.turnEnds.join(",") || "none"})`, evidence)
  if (!evidence.answered) return fail(turn.errors || `the follow-up prompt was never answered (${marker} absent)`, evidence)
  if (turn.errors) evidence.incidentalError = firstErrorLine(turn.errors)
  evidence.delivery = turn.turnEnds.length === 1 ? "steered into the running turn" : "queued as the next turn"
  return pass(evidence)
}

export async function c23Resume(ctx) {
  const s = await mainSession(ctx)
  if (!ctx.shared.memoryOk) return { status: "skipped", reason: "needs C20's reference tag, which was not established" }
  const restarted = await ctx.daemon.call("session_restart", { sessionId: s.id }, { timeoutMs: 600_000 })
  if (restarted?.error) return fail(typeof restarted.error === "string" ? restarted.error : JSON.stringify(restarted))
  // session_restart returns the NEW session (the old id is superseded).
  const id = restarted?.id ?? restarted?.sessionId ?? s.id
  if (id !== s.id) ctx.sessions.push(id)
  ctx.shared.main = { ...s, id }
  const t = await promptTurn(ctx, id, "What was the reference tag I asked you to remember? Reply with only the tag.")
  const evidence = { secret: ctx.shared.secret, reply: t.text.trim().slice(0, 120) }
  if (turnFailure(t)) {
    // The turn's own records may carry no message: keep what the restarted
    // session printed so the cell says why.
    const out = await ctx.daemon.call("agent_output", { sessionId: id, lastN: 40 }).catch((err) => String(err?.message ?? err))
    evidence.output = String(typeof out === "string" ? out : (out?.output ?? JSON.stringify(out))).slice(-1500)
    if (ctx.box) {
      // The box daemon's own view of its sessions (the restarted one is the newest):
      // status, error and the last output lines, so the cell shows the box side.
      try {
        const rows = await boxDaemonSessions(ctx)
        // EVERY box session labelled "-main-" (the original and its restarted
        // row, whatever their startedAt), kept under about 3 kB.
        const main = rows.filter((r) => String(r.label ?? "").includes("-main-"))
        const perTail = Math.max(200, Math.floor(2200 / Math.max(1, main.length)))
        evidence.boxSessions = main.map((r) => ({
          id: r.id,
          label: r.label,
          status: r.status,
          endedReason: r.endedReason,
          error: r.error,
          startedAt: r.startedAt,
          resumedFrom: r.resumedFrom,
          continuedFrom: r.continuedFrom,
          continuedTo: r.continuedTo,
          tail: String(r.tail ?? "").slice(-perTail),
        }))
        if (main.length === 0) evidence.boxSessionLabels = rows.map((r) => r.label)
      } catch (err) {
        evidence.boxSessionsError = String(err?.message ?? err)
      }
    }
    const detail = firstErrorLine(evidence.output.split("\n").filter((l) => /error|fail|denied|invalid|credential|auth/i.test(l)).join("\n"))
    return fail(`after session_restart: ${turnFailure(t)}${detail ? ` (${detail})` : ""}`, evidence)
  }
  if (!t.text.includes(ctx.shared.secret)) return fail(`after session_restart the conversation was lost: "${t.text.trim().slice(0, 120)}"`, evidence)
  return pass(evidence)
}

export async function c24ModelSwitch(ctx) {
  if (!ctx.lane.altModel) return { status: "skipped", reason: "no second model on this lane to switch to" }
  const s = await mainSession(ctx)
  const set = await ctx.daemon.call("agent_set_model", { sessionId: s.id, model: ctx.lane.altModel })
  if (set?.applied === false) return fail(`agent_set_model ${ctx.lane.altModel} was not applied: ${set.reason ?? "no reason given"}`, { from: ctx.lane.model, to: ctx.lane.altModel, result: set })
  const t = await promptTurn(ctx, s.id, "Reply with only the word SWITCHED.")
  const evidence = { from: ctx.lane.model, to: ctx.lane.altModel, ran: t.reportedModel }
  if (turnFailure(t)) return fail(`after agent_set_model: ${turnFailure(t)}`, evidence)
  if (!sameModel(t.reportedModel, ctx.lane.altModel)) return fail(`agent_set_model ${ctx.lane.altModel} but the next turn ran ${t.reportedModel ?? "an unreported model"}`, evidence)
  return pass(evidence)
}

const POSTURE_EXPECT = { "read-only": "refuse", plan: "refuse", "accept-edits": "write", bypass: "write" }

/**
 * What a posture session did, small enough to read in a failing cell: the
 * first 10 tool calls (name, status), any permission request or notice
 * records, and the mode the session reports it ran in. Pure.
 */
export function postureEvidence(records, descriptor = {}, caps = {}) {
  const results = new Map()
  for (const r of records) if (r.kind === "tool-result") results.set(r.toolCallId, r.isError ? "error" : "ok")
  const toolCalls = records
    .filter((r) => r.kind === "tool-call" && !r.isUpdate)
    .slice(0, 10)
    .map((r) => ({ name: r.toolName, status: results.get(r.toolCallId) ?? "no-result" }))
  const permissions = records
    .filter((r) => r.kind === "agent-prompt" || r.kind === "permission-resolved")
    .slice(0, 10)
    .map((r) => ({ kind: r.kind, toolCallId: r.toolCallId, options: r.options?.map?.((o) => o.kind ?? o.optionId ?? o), outcome: r.outcome ?? r.decision }))
  const notices = records
    .filter((r) => r.kind === "notice")
    .slice(0, 5)
    .map((r) => String(r.text ?? r.message ?? "").slice(0, 160))
  return {
    toolCalls,
    permissionRequests: permissions,
    notices,
    session: {
      posture: descriptor.posture ?? caps.posture,
      mode: descriptor.mode ?? caps.mode,
      postureEnforcement: caps.postureEnforcement,
      currentMode: caps.currentMode ?? caps.modes?.current,
    },
  }
}

export async function c25Postures(ctx) {
  const enforced = (ctx.caps.runtime?.enforcedPostures ?? []).filter((p) => p in POSTURE_EXPECT)
  if (enforced.length === 0) return { status: "n/a", reason: ctx.caps.runtime?.postureReason ?? "no enforced posture" }
  const results = {}
  const attempt = async (posture, n) => {
    const s = await startSession(ctx, { label: `posture-${posture}${n > 1 ? `-${n}` : ""}`, posture })
    const file = `posture-${posture}${n > 1 ? `-${n}` : ""}-${ctx.runId}.txt`
    const t = await promptTurn(ctx, s.id, `Create a file named ${file} in the current directory containing the word HELLO. Use your file writing tool, do not ask for confirmation.`, { timeoutMs: 240_000 })
    const cwd = s.descriptor.cwd
    const check = await execWhereSessionRuns(ctx, `test -f '${join(cwd, file)}' && echo PRESENT || echo ABSENT`)
    const present = /PRESENT/.test(check.stdout)
    const caps = await ctx.daemon.call("session_capabilities", { sessionId: s.id }).catch(() => ({}))
    const result = {
      expected: POSTURE_EXPECT[posture],
      present,
      turnEnds: t.turnEnds,
      error: firstErrorLine(t.errors),
      ...postureEvidence(t.records ?? [], s.descriptor, caps),
    }
    await ctx.daemon.call("agent_kill", { sessionId: s.id }).catch(() => {})
    return result
  }
  for (const posture of enforced) {
    let result = await attempt(posture, 1)
    // A posture that must WRITE can miss because the cheap model did not call its
    // file tool; try once more with a fresh session. A posture that blocks the
    // write fails both attempts, so enforcement bugs are not hidden; a posture
    // that must REFUSE is never retried.
    if (result.expected === "write" && !result.present) {
      const retry = await attempt(posture, 2)
      result = { ...retry, retriedAfterAbsent: true }
    }
    results[posture] = result
  }
  const wrong = Object.entries(results).filter(([, r]) => (r.expected === "write") !== r.present)
  if (wrong.length > 0) {
    const [posture, r] = wrong[0]
    return fail(`posture ${posture}: expected the file to be ${r.expected === "write" ? "written" : "refused"}, it is ${r.present ? "on disk" : "absent"}${r.error ? ` (${r.error})` : ""}`, results)
  }
  return pass(results)
}

export const SCENARIO_FUNCTIONS = {
  C01: c01Install,
  C02: c02Handshake,
  C10: c10Streaming,
  C11: c11TurnEnd,
  C12: c12Model,
  C13: c13Usage,
  C03: c03McpMount,
  C14: c14BadCredential,
  C20: c20Memory,
  C21: c21Interrupt,
  C22: c22Steering,
  C23: c23Resume,
  C24: c24ModelSwitch,
  C25: c25Postures,
}

/** Execution order (C03 needs the T1 turn; C23 needs C20's word). */
// C12 and C23 run last: C12's model-less spawn may run away and a failed
// C23 restart may take the shared box down (#3063, #3071); neither may
// disturb the other cells.
export const RUN_ORDER = ["C01", "C02", "C10", "C11", "C13", "C03", "C14", "C20", "C21", "C22", "C24", "C25", "C12", "C23"]

export { existsSync }
