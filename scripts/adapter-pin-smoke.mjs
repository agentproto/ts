#!/usr/bin/env node
/**
 * Smoke proof for an adapter pin change: spawn the adapter through the repo's
 * own CLI (`agentproto run <slug>`), dispatch ONE turn, and assert the reply.
 *
 * Subcommands:
 *   plan --base <git-ref>     print the matrix of adapters whose pin differs
 *                             from <git-ref> (JSON: {"include":[{"adapter":..}]})
 *   verdict --results <dir>   fold the per-adapter results into a loud summary
 *   run  --adapter <slug>     real spawn + one turn; writes a result and exits
 *        [--cli <cli.mjs>] [--timeout-ms <n>] [--result-out <file>]
 *
 * Outcomes of `run`:
 *   proven   exit 0, the reply contains PONG
 *   failed   exit 1 (spawn error, timeout, wrong or empty reply)
 *   skipped  exit 0 but LOUD (::warning:: + job summary): no credential for
 *            this adapter in this environment, or no smoke recipe. Skipped is
 *            never reported as proven.
 *
 * The opencode free route discovers a zero-priced model at run time from the
 * PINNED opencode's own model list, refreshed from models.dev (`--refresh`):
 * the catalog bundled in an opencode release goes stale (a retired free
 * model stays listed as active), and the refresh also writes the cache the
 * smoked run then reads, so discovery and run agree on what exists. A recipe
 * may name an explicit `model` (mastracode: the CLI's own default is an
 * OpenAI model, and this job only holds an Anthropic key for it).
 *
 * On failure the result names the run's first error line, not just its exit
 * code, and the whole output is printed in a collapsed log group.
 */

import { execFile, spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
// parseAdapterSource is also used by the opencode free-model probe (#3058).
import { collectPins, parseAdapterSource, pinsFromSources } from "./check-adapter-pins.mjs"

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "..")

/** The prompt must NOT contain the expected token, so an echoed prompt cannot pass. */
export const PROMPT =
  "Spell the word GNOP backwards, in capital letters. Reply with only that word and nothing else. Do not use any tools."
export const EXPECTED = "PONG"

/**
 * Per-adapter recipe. `env` lists alternative credential variables (any one
 * suffices); `freeRoute` means no credential, a free model is discovered.
 */
export const RECIPES = {
  opencode: { freeRoute: true },
  "claude-code": { env: ["ANTHROPIC_API_KEY"] },
  codex: { env: ["OPENAI_API_KEY"] },
  gemini: { env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  // Explicit model: mastracode's built-in default is an OpenAI model and the
  // job only has ANTHROPIC_API_KEY for these two.
  mastracode: { env: ["ANTHROPIC_API_KEY"], model: "anthropic/claude-sonnet-5-5" },
  "mastracode-inprocess": { env: ["ANTHROPIC_API_KEY"], model: "anthropic/claude-sonnet-5-5" },
}

/** `agentproto run` argv for one smoke turn. Pure. */
export function smokeArgs(adapter, recipe, discoveredModel) {
  const args = ["run", adapter, "--prompt", PROMPT]
  const model = discoveredModel ?? recipe?.model ?? null
  if (model) args.push("--model", model)
  return args
}

const ANSI_RE = /\u001b\[[0-9;]*m/g
const ERROR_LINE_RE = /(\[error\]|\bError:|\berror:|ERR_[A-Z_]+|refusing to|exited with code|not found)/i

/**
 * What a failed run says about itself: its first error-looking line (ANSI
 * stripped) and the last 40 lines. A CLI that dumps a long child stderr block
 * last would otherwise push its own error out of a short tail. Pure.
 */
export function summarizeFailure(out) {
  const lines = String(out ?? "").replace(ANSI_RE, "").split("\n").map((line) => line.trimEnd())
  const error = lines.find((line) => ERROR_LINE_RE.test(line))?.trim() ?? null
  const tail = lines.filter((line) => line.trim()).slice(-40).join("\n")
  return { error, tail }
}

/**
 * npx argv that lists opencode's models from the version the adapter pins,
 * with a refreshed catalog. Throws when the adapter's npx target is unpinned:
 * the probe must list exactly what the smoked run will spawn. Pure.
 */
export function freeModelProbeArgs(opencodeSource) {
  const pin = parseAdapterSource(opencodeSource).find((p) => p.package === "opencode-ai")
  const spawn = /["']opencode-ai@(\d+\.\d+\.\d+[^"']*)["']/.exec(opencodeSource)
  if (!pin || !spawn) throw new Error("opencode adapter npx target is not pinned (expected opencode-ai@<x.y.z>)")
  return ["-y", `opencode-ai@${spawn[1]}`, "models", "opencode", "--refresh", "--verbose"]
}

/** Decide whether a recipe can run with the given env. Pure. */
export function resolveRecipe(adapter, env) {
  const recipe = RECIPES[adapter]
  if (!recipe) return { action: "skip", reason: "no smoke recipe for this adapter" }
  if (recipe.freeRoute) return { action: "run", freeRoute: true }
  const present = recipe.env.find((name) => env[name])
  if (!present) {
    return { action: "skip", reason: `no credential: needs repo secret ${recipe.env.join(" or ")}` }
  }
  return { action: "run", freeRoute: false }
}

/** Pick a zero-priced active model from `opencode models <provider> --verbose`. Pure. */
export function pickFreeModel(verboseOutput) {
  const lines = verboseOutput.split("\n")
  const free = []
  for (let i = 0; i < lines.length; i++) {
    const header = /^([\w.-]+\/[\w.:/-]+)$/.exec(lines[i].trim())
    if (!header || lines[i + 1]?.trim() !== "{") continue
    let end = i + 1
    while (end < lines.length && lines[end] !== "}") end++
    let info
    try {
      info = JSON.parse(lines.slice(i + 1, end + 1).join("\n"))
    } catch {
      continue
    }
    const cost = info.cost
    const zero =
      cost && cost.input === 0 && cost.output === 0 && (cost.cache?.read ?? 0) === 0 && (cost.cache?.write ?? 0) === 0
    const textOut = info.capabilities?.output?.text !== false
    if (zero && info.status !== "deprecated" && textOut) free.push(header[1])
    i = end
  }
  free.sort()
  return free[0] ?? null
}

export function evaluateReply(output) {
  if (!output.trim()) return { ok: false, reason: "empty reply" }
  if (!output.includes(EXPECTED)) return { ok: false, reason: `reply does not contain ${EXPECTED}` }
  return { ok: true, reason: `reply contains ${EXPECTED}` }
}

/** Adapters whose npm pins differ between two pin sets. Pure. */
export function diffPins(basePins, headPins) {
  const key = (pin) => `${pin.adapter}\u0000${pin.package}`
  const base = new Map(basePins.map((pin) => [key(pin), pin.pinned]))
  const changed = new Map()
  for (const pin of headPins) {
    const before = base.get(key(pin))
    // A pin that is new on the head side counts as changed (before === undefined).
    if (before !== pin.pinned) {
      const list = changed.get(pin.adapter) ?? []
      list.push({ package: pin.package, from: before ?? null, to: pin.pinned })
      changed.set(pin.adapter, list)
    }
  }
  return [...changed.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([adapter, changes]) => ({ adapter, changes }))
}

/**
 * Plan from two readers `(adapter, "src/index.ts" | "package.json") -> text | null`.
 * Both sides read package.json as well as index.ts, so a dependency pin that
 * did not move is not mistaken for a new one. Pure.
 */
export function planFromSources(adapters, readHead, readBase) {
  const collect = (read) => {
    const pins = []
    for (const adapter of adapters) {
      const index = read(adapter, "src/index.ts")
      if (index === null) continue
      for (const pin of pinsFromSources(index, read(adapter, "package.json"))) pins.push({ adapter, ...pin })
    }
    return pins
  }
  return diffPins(collect(readBase), collect(readHead))
}

async function planFromGit(baseRef) {
  const adapters = [...new Set(collectPins().pins.map((pin) => pin.adapter))]
  const baseFiles = new Map()
  for (const adapter of adapters) {
    for (const file of ["src/index.ts", "package.json"]) {
      try {
        const { stdout } = await execFileAsync("git", ["show", `${baseRef}:adapters/${adapter}/${file}`], {
          cwd: ROOT,
          maxBuffer: 16 * 1024 * 1024,
        })
        baseFiles.set(`${adapter}/${file}`, stdout)
      } catch {
        // absent on the base side
      }
    }
  }
  const readHead = (adapter, file) => {
    const path = join(ROOT, "adapters", adapter, file)
    return existsSync(path) ? readFileSync(path, "utf8") : null
  }
  const readBase = (adapter, file) => baseFiles.get(`${adapter}/${file}`) ?? null
  return planFromSources(adapters, readHead, readBase)
}

function runCli(cli, args, { cwd, timeoutMs, env }) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, timeoutMs)
    child.stdout.on("data", (chunk) => (out += chunk))
    child.stderr.on("data", (chunk) => (out += chunk))
    child.on("close", (code) => {
      clearTimeout(timer)
      resolvePromise({ code, out, timedOut })
    })
    child.on("error", (error) => {
      clearTimeout(timer)
      resolvePromise({ code: 1, out: `${out}\n${error.message}`, timedOut })
    })
  })
}

async function discoverFreeModel() {
  const source = readFileSync(join(ROOT, "adapters", "opencode", "src", "index.ts"), "utf8")
  const { stdout } = await execFileAsync("npx", freeModelProbeArgs(source), {
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
  })
  return pickFreeModel(stdout)
}

async function runSmoke({ adapter, cli, timeoutMs, env }) {
  const decision = resolveRecipe(adapter, env)
  if (decision.action === "skip") return { adapter, status: "skipped", detail: decision.reason }
  let model = null
  if (decision.freeRoute) {
    try {
      model = await discoverFreeModel()
    } catch (error) {
      return { adapter, status: "failed", detail: `free model discovery failed: ${error.message}` }
    }
    if (!model) return { adapter, status: "failed", detail: "no zero-priced model found for the free route" }
  }
  const args = smokeArgs(adapter, RECIPES[adapter], model)
  model = model ?? RECIPES[adapter]?.model ?? null
  const cwd = mkdtempSync(join(tmpdir(), `pin-smoke-${adapter}-`))
  const { code, out, timedOut } = await runCli(cli, args, { cwd, timeoutMs, env })
  const { error, tail } = summarizeFailure(out)
  const why = error ? `: ${error}` : " (no error line in its output, see the full output group)"
  if (timedOut) return { adapter, status: "failed", model, detail: `timed out after ${timeoutMs} ms${why}`, tail, output: out }
  if (code !== 0) return { adapter, status: "failed", model, detail: `agentproto run exited ${code}${why}`, tail, output: out }
  const verdict = evaluateReply(out)
  return { adapter, status: verdict.ok ? "proven" : "failed", model, detail: verdict.reason, tail, ...(verdict.ok ? {} : { output: out }) }
}

function report(result) {
  const icon = { proven: "PROVEN", failed: "FAILED", skipped: "SKIPPED" }[result.status]
  const lines = [
    `### Adapter pin smoke: ${result.adapter}: ${icon}`,
    "",
    `- result: **${result.status}**${result.status === "skipped" ? " (NOT proven: this adapter was not exercised)" : ""}`,
    `- detail: ${result.detail}`,
  ]
  if (result.model) lines.push(`- model: \`${result.model}\``)
  if (result.status === "failed" && result.tail) lines.push("", "```", result.tail, "```")
  lines.push("")
  const text = lines.join("\n")
  console.log(text)
  if (result.output) {
    console.log("::group::Full agentproto run output")
    console.log(result.output)
    console.log("::endgroup::")
  }
  if (result.status === "skipped") {
    console.log(`::warning title=Adapter pin smoke SKIPPED (${result.adapter})::${result.detail}. The bumped pin is NOT proven.`)
  }
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`)
}

/** Fold per-adapter results into a loud verdict. Pure. */
export function buildVerdict(results) {
  const proven = results.filter((r) => r.status === "proven").map((r) => r.adapter)
  const skipped = results.filter((r) => r.status === "skipped")
  const failed = results.filter((r) => r.status === "failed")
  const lines = ["## Proof verdict", ""]
  lines.push(`- proven (really exercised): ${proven.length ? proven.join(", ") : "NONE"}`)
  lines.push(`- skipped (NOT proven): ${skipped.length ? skipped.map((r) => `${r.adapter} (${r.detail})`).join("; ") : "none"}`)
  lines.push(`- failed: ${failed.length ? failed.map((r) => r.adapter).join(", ") : "none"}`)
  const warning =
    results.length === 0
      ? "no smoke result was produced for the planned adapters: nothing is proven"
      : proven.length === 0 && failed.length === 0
        ? "every planned adapter was skipped: this PR's pin change is NOT proven by this check"
        : null
  if (warning) lines.push("", `**${warning}**`)
  return { text: `${lines.join("\n")}\n`, warning, proven, skipped, failed }
}

function flag(argv, name) {
  const index = argv.indexOf(name)
  return index === -1 ? null : argv[index + 1]
}

async function main() {
  const [command, ...argv] = process.argv.slice(2)
  if (command === "plan") {
    const base = flag(argv, "--base")
    if (!base) throw new Error("plan needs --base <git-ref>")
    const changed = await planFromGit(base)
    process.stdout.write(`${JSON.stringify({ include: changed.map(({ adapter }) => ({ adapter })), changed })}\n`)
    return
  }
  if (command === "run") {
    const adapter = flag(argv, "--adapter")
    if (!adapter) throw new Error("run needs --adapter <slug>")
    const cli = resolve(flag(argv, "--cli") ?? join(ROOT, "packages/cli/dist/cli.mjs"))
    if (!existsSync(cli)) throw new Error(`CLI not built: ${cli}`)
    const timeoutMs = Number(flag(argv, "--timeout-ms") ?? 240_000)
    const result = await runSmoke({ adapter, cli, timeoutMs, env: process.env })
    report(result)
    const out = flag(argv, "--result-out")
    if (out) writeFileSync(out, `${JSON.stringify(result)}\n`)
    process.exitCode = result.status === "failed" ? 1 : 0
    return
  }
  if (command === "verdict") {
    const dir = flag(argv, "--results")
    if (!dir) throw new Error("verdict needs --results <dir>")
    const results = existsSync(dir)
      ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
      : []
    const verdict = buildVerdict(results)
    console.log(verdict.text)
    if (verdict.warning) console.log(`::warning title=Adapter pin smoke proves nothing::${verdict.warning}`)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, verdict.text)
    return
  }
  throw new Error("usage: adapter-pin-smoke.mjs plan --base <ref> | run --adapter <slug>")
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null
if (invokedPath === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
