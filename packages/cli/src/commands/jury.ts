/**
 * `agentproto jury <run | status | cancel>` — the CLI surface of the jury
 * primitive (`@agentproto/jury` + the daemon's `jury_*` tools).
 *
 *   run      start a jury from a request file. Without `--wait` it prints the
 *            `juryId` and returns; with `--wait` it polls `jury_status` until
 *            the run settles and prints the report.
 *   status   read one run (`<juryId>`), or list recent runs.
 *   cancel   stop a running jury; its juror sessions are killed.
 *
 * Exit codes: 0 started / ok (and, with --wait, a jury that settled `done`),
 * 1 the run failed, was cancelled or was interrupted, 3 no daemon reachable
 * or the daemon refused the request, 64 usage.
 */

import { readFile } from "node:fs/promises"
import { parseArgs } from "node:util"
import { mcpToolCall, withDaemon } from "./workflow.js"

const USAGE = `agentproto jury — run, read and cancel jury runs

Usage:
  agentproto jury run --request <file.json> [--jury <name>] [--batch-id <id>]
                      [--batch-max-cost <usd>] [--wait] [--json]
  agentproto jury run --resume <juryId> [--wait] [--json]
  agentproto jury status [<juryId>] [--json]
  agentproto jury cancel <juryId> [--json]
  agentproto jury --help

run:
  Sends the request to the local daemon (jury_run). The request is a JuryRequest
  (see packages/jury/CONTRACT.md): subject, criteria, and either \`jury\` (a name
  from ~/.agentproto/juries.json) or inline \`jurors\`. --jury sets or overrides
  the jury name. --resume continues an interrupted, cancelled or failed run from
  its last complete round. --wait blocks until the report is ready.
`

const SLEEP_MS = 2_000

type RunView = {
  juryId?: string
  status?: string
  juryStatus?: string
  error?: string
  report?: unknown
  [key: string]: unknown
}

const print = (json: boolean, value: unknown, text: string): void => {
  console.log(json ? JSON.stringify(value, null, 2) : text)
}

export async function runJury(args: readonly string[]): Promise<number> {
  const [verb, ...rest] = args
  if (!verb || verb === "--help" || verb === "-h" || verb === "help") {
    console.log(USAGE)
    return verb ? 0 : 64
  }
  try {
    switch (verb) {
      case "run":
        return await juryRun(rest)
      case "status":
        return await juryStatus(rest)
      case "cancel":
        return await juryCancel(rest)
      default:
        console.error(`agentproto jury: unknown command '${verb}'\n\n${USAGE}`)
        return 64
    }
  } catch (err) {
    console.error(`agentproto jury ${verb}: ${err instanceof Error ? err.message : String(err)}`)
    return 3
  }
}

async function juryRun(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: {
      request: { type: "string" },
      jury: { type: "string" },
      resume: { type: "string" },
      "batch-id": { type: "string" },
      "batch-max-cost": { type: "string" },
      wait: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  })
  if (!values.request && !values.resume) {
    console.error("agentproto jury run: pass --request <file.json> or --resume <juryId>")
    return 64
  }
  const callArgs: Record<string, unknown> = {}
  if (values.resume) callArgs.resume = values.resume
  else {
    let request: Record<string, unknown>
    try {
      request = JSON.parse(await readFile(values.request as string, "utf8")) as Record<string, unknown>
    } catch (err) {
      console.error(`agentproto jury run: cannot read the request file: ${err instanceof Error ? err.message : String(err)}`)
      return 64
    }
    if (values.jury) {
      request.jury = values.jury
      delete request.jurors
    }
    if (values["batch-id"]) request.batchId = values["batch-id"]
    callArgs.request = request
  }
  if (values["batch-max-cost"]) {
    const cap = Number(values["batch-max-cost"])
    if (!(cap > 0)) {
      console.error("agentproto jury run: --batch-max-cost must be a positive number of USD")
      return 64
    }
    callArgs.batchMaxCostUsd = cap
  }
  const d = await withDaemon("jury")
  if (!d.ok) return d.code
  const json = values.json === true
  const started = (await mcpToolCall(d.endpoint, "jury_run", callArgs)) as RunView
  if (!started.juryId) {
    console.error(`agentproto jury run: ${started.error ?? "the daemon did not return a juryId"}`)
    return 3
  }
  if (!values.wait) {
    print(json, started, `jury ${started.juryId} started (journal: ${String(started.journalPath ?? "")})`)
    return 0
  }
  let view: RunView = started
  for (;;) {
    view = (await mcpToolCall(d.endpoint, "jury_status", { juryId: started.juryId })) as RunView
    if (view.status && view.status !== "running") break
    await new Promise((resolve) => setTimeout(resolve, SLEEP_MS))
  }
  print(json, view, `jury ${view.juryId}: ${view.status}${view.juryStatus ? ` (${view.juryStatus})` : ""}${view.error ? ` — ${view.error}` : ""}`)
  return view.status === "done" ? 0 : 1
}

async function juryStatus(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { json: { type: "boolean", default: false } },
  })
  const d = await withDaemon("jury")
  if (!d.ok) return d.code
  const view = (await mcpToolCall(d.endpoint, "jury_status", positionals[0] ? { juryId: positionals[0] } : {})) as RunView & {
    runs?: RunView[]
  }
  if (view.runs) {
    print(values.json === true, view, view.runs.map((r) => `${r.juryId}  ${r.status}${r.juryStatus ? ` (${r.juryStatus})` : ""}`).join("\n") || "no jury runs")
  } else {
    print(values.json === true, view, `jury ${view.juryId}: ${view.status}${view.juryStatus ? ` (${view.juryStatus})` : ""}`)
  }
  return 0
}

async function juryCancel(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: { json: { type: "boolean", default: false } },
  })
  const juryId = positionals[0]
  if (!juryId) {
    console.error("agentproto jury cancel: pass a <juryId>")
    return 64
  }
  const d = await withDaemon("jury")
  if (!d.ok) return d.code
  const res = (await mcpToolCall(d.endpoint, "jury_cancel", { juryId })) as { cancelled?: boolean; status?: string }
  print(values.json === true, res, res.cancelled ? `jury ${juryId} cancelled` : `jury ${juryId} not running (${res.status ?? "unknown"})`)
  return 0
}
