/**
 * `agentproto tools [--json]`
 * `agentproto call <name> [--<field> value ...] [--input @file.json] [--json]`
 *
 * The daemon's tools by their MCP name, over the generic REST path
 * (`GET /tools`, `POST /tools/<name>`): the same tools, identity, rights and
 * validation as `/mcp`.
 *
 * Exit codes: 0 ok, 2 invalid input, 1 a refusal or a failure (its code is printed).
 */

import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import { daemonFetch, discoverDaemon, printNoDaemonError } from "./_daemon-helpers.js"
import { argumentsFromValues, describeInputs, optionsFromSchema, type FieldOption } from "../lib/tool-schema-options.js"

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

const CALL_USAGE = `agentproto call — call a daemon tool by its MCP name

Usage:
  agentproto call <name> [--<field> <value> ...] [--input <@file.json|json>] [--json]
  agentproto call <name> --help

Options come from the tool's input schema (see \`agentproto call <name> --help\`).
A field that is not a scalar or a list of scalars is passed through --input;
a --<field> option overrides the same field of --input.

  --input <@file.json|json>  The arguments as a JSON object, from a file (@path) or inline.
  --json                     Print the full answer as JSON (the full error on a failure).
  --help                     Show this help (with the tool's options when a name is given).

Exit codes: 0 ok, 2 invalid input, 1 a refusal or a failure (the code is printed).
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
  return status === 400 ? 2 : 1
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

  const parseOptions: Record<string, { type: "string" | "boolean"; multiple?: boolean }> = { json: { type: "boolean" }, input: { type: "string" } }
  for (const f of schemaOptions.options as readonly FieldOption[]) {
    parseOptions[f.name] = f.kind === "boolean" ? { type: "boolean" } : { type: "string", multiple: f.kind.endsWith("[]") }
  }
  for (const f of schemaOptions.options as readonly FieldOption[]) {
    if (f.kind === "boolean" && !(`no-${f.name}` in parseOptions)) parseOptions[`no-${f.name}`] = { type: "boolean" }
  }
  let body: Record<string, unknown>
  try {
    const parsed = parseArgs({ args: rest, options: parseOptions, allowPositionals: false })
    const fromInput = typeof parsed.values.input === "string" ? readInput(parsed.values.input) : {}
    body = { ...fromInput, ...argumentsFromValues(schemaOptions, parsed.values as Record<string, string | boolean | string[]>) }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    const hint = schemaOptions.inputOnly.length > 0 ? `\nFields reachable through --input only:\n${schemaOptions.inputOnly.map(f => `  ${f.name} (${f.why})`).join("\n")}` : ""
    if (json) out(JSON.stringify({ error: "invalid_input", message }, null, 2))
    else err(`agentproto call ${name}: ${message}${hint}`)
    return 2
  }

  const res = await daemonFetch(`${ep.url}/tools/${encodeURIComponent(name)}`, { method: "POST", headers: headersOf(ep, true), body: JSON.stringify(body) })
  const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) return fail(res.status, answer, json)
  if (json) out(JSON.stringify(answer, null, 2))
  else out(typeof answer.result === "string" ? answer.result : JSON.stringify(answer.result, null, 2))
  return 0
}
