/**
 * `agentproto tools [--json]`
 * `agentproto call <name> [--<field> value ...] [--input @file.json] [--json] [--wait-for-job [--job-timeout <s>]]`
 *
 * The daemon's tools by their MCP name, over the generic REST path
 * (`GET /tools`, `POST /tools/<name>`, `GET /tools/jobs/<id>`): the same tools,
 * identity, rights and validation as `/mcp`. What is printed for each kind of
 * result is in `lib/tool-result.ts`.
 *
 * Exit codes: 0 ok, 2 invalid input, 1 a refusal or a failure (its code is printed).
 */

import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { daemonFetch, discoverDaemon, printNoDaemonError } from "./_daemon-helpers.js"
import { checkDaemonWriteHome } from "../daemon-target.js"
import { argumentsFromValues, describeInputs, optionsFromSchema, type FieldOption } from "../lib/tool-schema-options.js"
import { cliResultOf, exitOf, printCliResult, type CliResult } from "../lib/tool-result.js"

interface ListedTool {
  name: string
  description?: string
  inputSchema?: unknown
  access: string
}

const TOOLS_USAGE = `agentproto tools — list the tools the daemon lets this caller call

Usage:
  agentproto tools [--json]

Each tool is called by its MCP name with \`agentproto call <name>\`.
`

/** How long `--wait-for-job` waits by default, in seconds. */
const DEFAULT_WAIT_S = 600

const CALL_USAGE = `agentproto call — call a daemon tool by its MCP name

Usage:
  agentproto call <name> [--<field> <value> ...] [--input <@file.json|json>] [--json]
  agentproto call <name> --help

Options come from the tool's input schema (see \`agentproto call <name> --help\`).
A field that is not a scalar or a list of scalars is passed through --input;
a --<field> option overrides the same field of --input.

  --input <@file.json|json>  The arguments as a JSON object, from a file (@path) or inline.
  --json                     Print the full answer as JSON (the full error on a failure).
  --wait-for-job             A call that went on as a tool job: wait for its result.
  --job-timeout <seconds>    How long --wait-for-job waits (default ${DEFAULT_WAIT_S}); then wait_timed_out, the job id, exit 1.
  --help                     Show this help (with the tool's options when a name is given).

A paged tool prints its items and, when there are more, on stderr the same command with the --cursor of the next page.
A tool field named json, input, help, wait-for-job or job-timeout is passed through --input.
A tool field named wait is still --wait: it is the tool's own argument, not --wait-for-job.

Exit codes: 0 ok, 2 invalid input, 1 a refusal, a conflict, a failure or a wait that ran out (the code is printed).
`

const out = (text: string): void => void process.stdout.write(text.endsWith("\n") ? text : `${text}\n`)
const err = (text: string): void => void process.stderr.write(text.endsWith("\n") ? text : `${text}\n`)

async function daemonUrl(verb: string): Promise<{ url: string; token?: string } | undefined> {
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, verb)
    return undefined
  }
  return report.found
}

/**
 * The bearer, and inside a daemon-spawned session the caller-session claim
 * (`AGENTPROTO_SESSION_ID`), as other session-aware verbs send it. The daemon
 * then answers as that session: refused when its harness receives a session
 * token this call does not carry, else with the session's recorded refusals.
 * Never the operator's rights.
 */
export function headersOf(ep: { token?: string }, json: boolean, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const self = env.AGENTPROTO_SESSION_ID?.trim()
  return {
    ...(ep.token ? { authorization: `Bearer ${ep.token}` } : {}),
    ...(self ? { "x-agentproto-caller-session-id": self } : {}),
    ...(json ? { "content-type": "application/json" } : {}),
  }
}

async function fetchTools(ep: { url: string; token?: string }): Promise<{ ok: true; tools: ListedTool[] } | { ok: false; status: number; body: Record<string, unknown> }> {
  const res = await daemonFetch(`${ep.url}/tools`, { headers: headersOf(ep, false) })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return res.ok ? { ok: true, tools: (body.tools ?? []) as ListedTool[] } : { ok: false, status: res.status, body }
}

/** Print a refusal or failure the way the verb's `--json` flag asks; the exit code follows the status. */
function fail(status: number, body: Record<string, unknown>, json: boolean): number {
  if (json) out(JSON.stringify(body, null, 2))
  else err(`${String(body.error ?? "error")}: ${String(body.message ?? `the daemon answered ${status}`)}`)
  return exitOf(status)
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/**
 * `--wait-for-job`: read the job at its `Location` (`GET /tools/jobs/<id>`, which reads it through `tool_job_get`)
 * until it is no longer running, at most `timeoutMs`. Undefined when the time ran out.
 */
export async function waitForJob(
  ep: { url: string; token?: string },
  job: Extract<CliResult, { kind: "job" }>,
  timeoutMs: number,
  pause: (ms: number) => Promise<void> = sleep,
): Promise<CliResult | undefined> {
  const url = new URL(job.location ?? `/tools/jobs/${encodeURIComponent(job.jobId)}`, ep.url).toString()
  const deadline = Date.now() + timeoutMs
  let delay = 250
  for (;;) {
    const res = await daemonFetch(url, { headers: headersOf(ep, false) })
    const read = cliResultOf(res.status, (await res.json().catch(() => ({}))) as Record<string, unknown>, res.headers.get("location"))
    if (read.kind !== "job") return read
    const left = deadline - Date.now()
    if (left <= 0) return undefined
    // The last pause stops at the deadline, then one more read: the wait never ends before the time it was given.
    await pause(Math.min(delay, left))
    delay = Math.min(delay * 2, 5_000)
  }
}

export async function runTools(argv: string[]): Promise<number> {
  let values: { json?: boolean; help?: boolean }
  try {
    values = parseArgs({ args: argv, options: { json: { type: "boolean" }, help: { type: "boolean", short: "h" } }, allowPositionals: false }).values
  } catch (e) {
    err(`agentproto tools: ${e instanceof Error ? e.message : String(e)}`)
    return 2
  }
  if (values.help) {
    out(TOOLS_USAGE)
    return 0
  }
  const ep = await daemonUrl("agentproto tools")
  if (!ep) return 1
  const listed = await fetchTools(ep)
  if (!listed.ok) return fail(listed.status, listed.body, values.json === true)
  if (values.json) {
    out(JSON.stringify({ tools: listed.tools }, null, 2))
    return 0
  }
  const width = Math.max(0, ...listed.tools.map(t => t.name.length))
  for (const t of listed.tools) out(`${t.name.padEnd(width)}  ${t.access.padEnd(7)}  ${(t.description ?? "").split("\n")[0]}`)
  return 0
}

function readInput(spec: string): Record<string, unknown> {
  const text = spec.startsWith("@") ? readFileSync(spec.slice(1), "utf8") : spec
  const value: unknown = JSON.parse(text)
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("--input must be a JSON object")
  return value as Record<string, unknown>
}

export async function runCall(argv: string[]): Promise<number> {
  const name = argv[0] !== undefined && !argv[0].startsWith("-") ? argv[0] : undefined
  const rest = name === undefined ? argv : argv.slice(1)
  const wantsHelp = rest.includes("--help") || rest.includes("-h")
  if (name === undefined) {
    if (wantsHelp) {
      out(CALL_USAGE)
      return 0
    }
    err("agentproto call: a tool name is required (see `agentproto tools`)")
    return 2
  }
  const ep = await daemonUrl("agentproto call")
  if (!ep) return 1
  const json = rest.includes("--json")
  const listed = await fetchTools(ep)
  if (!listed.ok) return fail(listed.status, listed.body, json)
  const tool = listed.tools.find(t => t.name === name)
  if (!tool) return fail(404, { error: "tool_not_found", message: `no tool "${name}" is available to this caller (see \`agentproto tools\`)` }, json)
  const schemaOptions = optionsFromSchema(tool.inputSchema)
  if (wantsHelp) {
    out(`${CALL_USAGE}\n${name}: ${(tool.description ?? "").split("\n")[0]}\nOptions of ${name}:\n${describeInputs(schemaOptions).join("\n") || "  (none)"}`)
    return 0
  }

  const parseOptions: Record<string, { type: "string" | "boolean"; multiple?: boolean }> = {
    json: { type: "boolean" },
    input: { type: "string" },
    "wait-for-job": { type: "boolean" },
    "job-timeout": { type: "string" },
  }
  for (const f of schemaOptions.options as readonly FieldOption[]) {
    parseOptions[f.name] = f.kind === "boolean" ? { type: "boolean" } : { type: "string", multiple: f.kind.endsWith("[]") }
  }
  for (const f of schemaOptions.options as readonly FieldOption[]) {
    if (f.kind === "boolean" && !(`no-${f.name}` in parseOptions)) parseOptions[`no-${f.name}`] = { type: "boolean" }
  }
  let body: Record<string, unknown>
  let wait: number | undefined
  try {
    const parsed = parseArgs({ args: rest, options: parseOptions, allowPositionals: false })
    const { "wait-for-job": wants, "job-timeout": waitTimeout, ...values } = parsed.values as Record<string, string | boolean | string[]>
    if (waitTimeout !== undefined && wants !== true) throw new Error("--job-timeout needs --wait-for-job")
    if (wants === true) {
      const seconds = waitTimeout === undefined ? DEFAULT_WAIT_S : Number(waitTimeout)
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("--job-timeout must be a positive number of seconds")
      wait = seconds * 1000
    }
    const fromInput = typeof values.input === "string" ? readInput(values.input) : {}
    body = { ...fromInput, ...argumentsFromValues(schemaOptions, values) }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    const hint = schemaOptions.inputOnly.length > 0 ? `\nFields reachable through --input only:\n${schemaOptions.inputOnly.map(f => `  ${f.name} (${f.why})`).join("\n")}` : ""
    if (json) out(JSON.stringify({ error: "invalid_input", message }, null, 2))
    else err(`agentproto call ${name}: ${message}${hint}`)
    return 2
  }

  if (tool.access !== "read") {
    const homeCheck = await checkDaemonWriteHome(ep.url, {}, `call ${name}`)
    if (!homeCheck.ok) return fail(403, { error: "daemon_home_mismatch", message: homeCheck.message }, json)
  }
  const res = await daemonFetch(`${ep.url}/tools/${encodeURIComponent(name)}`, { method: "POST", headers: headersOf(ep, true), body: JSON.stringify(body) }, { homeChecked: true })
  let result = cliResultOf(res.status, (await res.json().catch(() => ({}))) as Record<string, unknown>, res.headers.get("location"))
  if (result.kind === "job" && wait !== undefined) {
    const settled = await waitForJob(ep, result, wait)
    if (!settled) {
      const message = `tool job ${result.jobId} is still running after ${wait / 1000} s; read it later with \`agentproto call tool_job_get --jobId ${result.jobId}\``
      return printCliResult(name, { kind: "error", code: "wait_timed_out", message, exit: 1, body: { error: "wait_timed_out", message, jobId: result.jobId } }, json, { out, err })
    }
    result = settled
  }
  return printCliResult(name, result, json, { out, err }, rest)
}
