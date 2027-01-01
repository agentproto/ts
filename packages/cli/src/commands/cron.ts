/**
 * `agentproto cron add  --schedule <cron> [--command <cmd> --args <arg>...
 *                         | --harness <slug> --prompt <text>]
 *                        [--label <text>] [--once]`
 * `agentproto cron list [--json]`
 * `agentproto cron remove <id>`
 * `agentproto cron run   <id>`
 *
 * Manage durable cron jobs on the daemon. Jobs persist to
 * ~/.agentproto/cron-jobs.json and survive daemon restarts.
 *
 * Skipped fires during downtime are NOT backfilled — recurring
 * jobs resume from "now" after a restart.
 */

import { parseArgs } from "node:util"
import { resolve } from "node:path"
import {
  discoverDaemon,
  printNoDaemonError,
  httpPostJson,
  httpGetJson,
  httpDelete,
} from "./_daemon-helpers.js"
import { parseDuration } from "../util/duration.js"
import { harnessFlag } from "../util/harness-flag.js"

const USAGE = `agentproto cron — manage durable cron jobs on the daemon

Usage:
  agentproto cron add --schedule <cron-expr>
                      (--command <cmd> [--args <arg>...] [--cwd <dir>] [--timeout-ms <duration>]
| --harness <slug> --prompt <text> [--cwd <dir>] [--model <id>]
                        | --target-session <id> --prompt <text>)
                      [--options-json <json|@file>] [--label <text>] [--once]
                      [--notify always|onFailure] [--json]
  agentproto cron list [--json]
  agentproto cron remove <id>
  agentproto cron run    <id> [--json]

--timeout-ms <duration>: bare integer = milliseconds (unchanged), or an
  explicit \`ms\` suffix (e.g. 30000ms). The flag name already declares its
  unit, so s/m/h suffixes are rejected rather than silently reinterpreted.

Schedule is a 5-field cron expression in local time:
  minute(0-59) hour(0-23) day-of-month(1-31) month(1-12) day-of-week(0-7,0=Sun)

By default jobs recur indefinitely. Pass --once to fire once then deactivate.

Command jobs must be allowlisted in <workspace>/.agentproto/allowed-commands.json.

--notify always|onFailure controls how loudly a successful command run is
heard by followers. The default, always, wakes them. onFailure lands the
success in their inbox as fyi and only a non-zero exit wakes them.

Three action kinds:
  --command <cmd>         Run an allowlisted shell command.
  --harness <slug>        Spawn a brand-new agent session and prompt it.
                          (--adapter is a deprecated alias, removed in the
                          next major of @agentproto/runtime.)
  --target-session <id>   Re-prompt an existing, already-running session in
                          place — no new session is spawned. Use for a
                          durable session a cron job periodically checks in on.
                          The target may also be an AGENT LABEL, spelled
                          'agent:<label>': the job then resolves the label to
                          the live session carrying it AT FIRE TIME, so it
                          survives the agent being relaunched under a new id.
                          PREFER the label for any reminder meant for an agent.
                          A named agent's session id is recorded as its label.

--options-json <json|@file> (agent kind only): extra agent_start spawn fields
  beyond the discrete flags, so a cron job can spawn a session exactly like
  \`agentproto sessions start\` does at a fixed time. The daemon validates the
  merged fields with the same agent_start schema (mcpServers, accessProfile,
  worktree, sandbox, label, title, auth, …). Discrete flags (--cwd, --model,
  --harness) win over a colliding key in --options-json. A "kind" key is
  refused — the action kind comes from the discrete flags only.

Examples:
  agentproto cron add --schedule "* * * * *" --command echo --args hello --once
  agentproto cron add --schedule "0 9 * * 1-5" --harness claude-code --prompt "daily standup"
  agentproto cron add --schedule "*/15 * * * *" --target-session agent:pm --prompt "status?"
  agentproto cron add --schedule "*/15 * * * *" --target-session sess_abc123 --prompt "status?"
  agentproto cron add --schedule "0 */2 * * *" --harness pi --model openrouter/z-ai/glm-5.3-flash \
    --prompt "health check" --options-json '{"mcpServers":[{"name":"gateway","transport":"http","ref":"http://127.0.0.1:18790/mcp"}]}'
  agentproto cron list --json
  agentproto cron remove <id>
  agentproto cron run    <id>
`

export async function runCron(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }

  const sub = args[0]
  const rest = args.slice(1)

  switch (sub) {
    case "add":
      return runCronAdd(rest)
    case "list":
      return runCronList(rest)
    case "remove":
    case "delete":
    case "rm":
      return runCronRemove(rest)
    case "run":
      return runCronRun(rest)
    default:
      process.stderr.write(
        sub
          ? `agentproto cron: unknown sub-command '${sub}'\n\n${USAGE}`
          : USAGE,
      )
      return sub ? 2 : 0
  }
}

// ── cron add ────────────────────────────────────────────────────────

async function runCronAdd(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: args as string[],
    allowPositionals: true,
    options: {
      schedule:         { type: "string" },
      command:          { type: "string" },
      args:             { type: "string", multiple: true },
      harness:          { type: "string" },
      adapter:          { type: "string" },
      "target-session": { type: "string" },
      prompt:           { type: "string" },
      cwd:              { type: "string" },
      model:            { type: "string" },
      "options-json":   { type: "string" },
      "timeout-ms":     { type: "string" },
      label:            { type: "string" },
      notify:           { type: "string" },
      once:             { type: "boolean", default: false },
      json:             { type: "boolean", default: false },
    },
    strict: false,
  })

  if (positionals.length > 0 || !values.schedule) {
    process.stderr.write("agentproto cron add: --schedule is required\n\n" + USAGE)
    return 2
  }
  const harness = harnessFlag(values, "agentproto cron add")
  const kindsGiven = [values.command, harness, values["target-session"]].filter(Boolean).length
  if (kindsGiven === 0) {
    process.stderr.write(
      "agentproto cron add: one of --command, --harness, or --target-session is required\n\n" + USAGE,
    )
    return 2
  }
  if (kindsGiven > 1) {
    process.stderr.write(
      "agentproto cron add: --command, --harness, and --target-session are mutually exclusive\n\n" + USAGE,
    )
    return 2
  }
  if (harness && !values.prompt) {
    process.stderr.write(
      "agentproto cron add: --prompt is required when using --harness\n\n" + USAGE,
    )
    return 2
  }
  if (values["target-session"] && !values.prompt) {
    process.stderr.write(
      "agentproto cron add: --prompt is required when using --target-session\n\n" + USAGE,
    )
    return 2
  }
  if (values.notify !== undefined && values.notify !== "always" && values.notify !== "onFailure") {
    process.stderr.write("agentproto cron add: --notify must be always or onFailure\n\n" + USAGE)
    return 2
  }

  // The flag's own name already declares milliseconds — msOnly skips the
  // bare-number-under-1000 units-slip guard (unambiguous here) and rejects
  // a suffix other than `ms` instead of silently misparsing it (a `30s`
  // would otherwise have its "30" grabbed and its "s" dropped).
  let commandTimeoutMs: number | undefined
  if (values["timeout-ms"]) {
    const parsed = parseDuration(values["timeout-ms"] as string, "--timeout-ms", { msOnly: true })
    if (!parsed.ok) {
      process.stderr.write(`agentproto cron add: ${parsed.error}\n`)
      return 2
    }
    commandTimeoutMs = parsed.ms
  }

  // Parse --options-json client-side (same @file convention as
  // `sessions start --options-json`) so malformed JSON fails fast, before
  // any network activity. Agent-kind only: those fields are agent_start
  // spawn fields; --command / --target-session actions have no equivalent.
  let extraAgentFields: Record<string, unknown> | undefined
  if (values["options-json"] !== undefined) {
    if (!harness) {
      process.stderr.write(
        "agentproto cron add: --options-json only applies to --harness (agent) jobs\n",
      )
      return 2
    }
    const raw = values["options-json"] as string
    let text: string
    if (raw.startsWith("@")) {
      const filePath = resolve(raw.slice(1))
      try {
        const { readFile } = await import("node:fs/promises")
        text = await readFile(filePath, "utf8")
      } catch (err) {
        process.stderr.write(
          `agentproto cron add: could not read --options-json file "${filePath}": ${err instanceof Error ? err.message : String(err)}\n`,
        )
        return 2
      }
    } else {
      text = raw
    }
    try {
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("expected a JSON object of agent_start fields")
      }
      const fields = parsed as Record<string, unknown>
      if ("kind" in fields) {
        throw new Error('"kind" is derived from the discrete flags and cannot be overridden')
      }
      extraAgentFields = fields
    } catch (err) {
      process.stderr.write(
        `agentproto cron add: invalid --options-json: ${err instanceof Error ? err.message : String(err)}\n`,
      )
      return 2
    }
  }

  // The `prompt-session` target: a session id, or an AGENT LABEL spelled
  // `agent:<label>`. A label target is resolved by the daemon to the live
  // session carrying that label AT FIRE TIME, so the job survives the agent
  // being relaunched under a new id.
  let promptTarget: { sessionId?: string; agent?: string } | undefined
  if (values["target-session"]) {
    const target = (values["target-session"] as string).trim()
    const m = /^agent:(.*)$/i.exec(target)
    if (m) {
      const label = (m[1] ?? "").trim()
      if (!label) {
        process.stderr.write(
          "agentproto cron add: --target-session agent:<label> needs a non-empty label\n",
        )
        return 2
      }
      promptTarget = { agent: label }
    } else {
      if (!target) {
        process.stderr.write("agentproto cron add: --target-session must not be empty\n")
        return 2
      }
      promptTarget = { sessionId: target }
    }
  }

  const action = values.command
    ? {
        kind: "command" as const,
        command: values.command,
        ...(values["args"] ? { args: values["args"] as string[] } : {}),
        ...(values.cwd ? { cwd: values.cwd } : {}),
        ...(commandTimeoutMs !== undefined ? { timeoutMs: commandTimeoutMs } : {}),
      }
    : values["target-session"]
      ? {
          kind: "prompt-session" as const,
          ...promptTarget!,
          prompt: values.prompt as string,
        }
      : {
          // Discrete flags win over a colliding key in --options-json; the
          // daemon validates the merged fields with the agent_start schema.
          ...extraAgentFields,
          kind: "agent" as const,
          harness: harness as string,
          prompt: values.prompt as string,
          ...(values.cwd ? { cwd: values.cwd } : {}),
          ...(values.model ? { model: values.model } : {}),
        }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto cron add")
    return 1
  }
  const ep = report.found

  let result: Record<string, unknown>
  try {
    result = await httpPostJson<Record<string, unknown>>(
      `${ep.url}/cron`,
      {
        schedule: values.schedule,
        recurring: !values.once,
        ...(values.label ? { label: values.label } : {}),
        ...(values.notify ? { notify: values.notify } : {}),
        action,
      },
      ep.token,
    )
  } catch (err) {
    process.stderr.write(
      `agentproto cron add: request failed: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    return 0
  }

  if (result["error"]) {
    process.stderr.write(
      `agentproto cron add: ${String(result["message"] ?? result["error"])}\n`,
    )
    return 1
  }
  process.stdout.write(
    `\u2713 Created cron job ${String(result["id"])}\n` +
      `  Schedule:  ${String(result["schedule"])}\n` +
      `  Recurring: ${String(result["recurring"])}\n` +
      `  Next run:  ${String(result["nextRunAt"] ?? "(computing)")}\n` +
      keptTargetLine(result["action"]),
  )
  return 0
}

/** The target the daemon kept for a `prompt-session` job (it may record an
 *  agent label in place of the session id given). */
function keptTargetLine(action: unknown): string {
  const a = action as { kind?: string; agent?: string; sessionId?: string; fromSessionId?: string } | undefined
  if (a?.kind !== "prompt-session") return ""
  if (!a.agent) return `  Target:    session ${a.sessionId}\n`
  const trace = a.fromSessionId ? ` (recorded instead of session ${a.fromSessionId})` : ""
  return `  Target:    agent:${a.agent}${trace}\n`
}

// ── cron list ───────────────────────────────────────────────────────

async function runCronList(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: args as string[],
    options: {
      json: { type: "boolean", default: false },
    },
    strict: false,
  })

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto cron list")
    return 1
  }
  const ep = report.found

  let result: { jobs?: unknown[] }
  try {
    result = await httpGetJson<{ jobs?: unknown[] }>(`${ep.url}/cron`)
  } catch (err) {
    process.stderr.write(
      `agentproto cron list: request failed: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    return 0
  }

  const jobs = result.jobs ?? []
  if (jobs.length === 0) {
    process.stdout.write("No cron jobs defined.\n")
    return 0
  }

  process.stdout.write(`${jobs.length} cron job(s):\n\n`)
  for (const job of jobs) {
    const j = job as Record<string, unknown>
    const active   = j["active"]    ? "active"   : "inactive"
    const recurring = j["recurring"] ? "recurring" : "one-shot"
    const lr = j["lastResult"] as Record<string, unknown> | undefined
    process.stdout.write(
      `  ${String(j["id"])}\n` +
        `    Label:    ${String(j["label"] ?? "(none)")}\n` +
        `    Schedule: ${String(j["schedule"])}  (${recurring}, ${active})\n` +
        `    Notify:    ${String(j["notify"] ?? "always")}\n` +
        `    Next run: ${String(j["nextRunAt"] ?? "\u2014")}\n` +
        `    Last run: ${String(j["lastRunAt"] ?? "\u2014")}\n` +
        (lr
          ? `    Last result: ${lr["ok"] ? "\u2713" : "\u2717"} ${String(lr["summary"])}\n`
          : "") +
        "\n",
    )
  }
  return 0
}

// ── cron remove ─────────────────────────────────────────────────────

async function runCronRemove(args: readonly string[]): Promise<number> {
  const { positionals } = parseArgs({
    args: args as string[],
    allowPositionals: true,
    options: {},
    strict: false,
  })

  const id = positionals[0]
  if (!id) {
    process.stderr.write("agentproto cron remove: <id> is required\n")
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto cron remove")
    return 1
  }
  const ep = report.found

  try {
    await httpDelete(`${ep.url}/cron/${encodeURIComponent(id)}`, ep.token)
  } catch (err) {
    process.stderr.write(
      `agentproto cron remove: request failed: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  process.stdout.write(`\u2713 Removed cron job ${id}\n`)
  return 0
}

// ── cron run ─────────────────────────────────────────────────────────

async function runCronRun(args: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: args as string[],
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
    },
    strict: false,
  })

  const id = positionals[0]
  if (!id) {
    process.stderr.write("agentproto cron run: <id> is required\n")
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto cron run")
    return 1
  }
  const ep = report.found

  let result: Record<string, unknown>
  try {
    result = await httpPostJson<Record<string, unknown>>(
      `${ep.url}/cron/${encodeURIComponent(id)}/run`,
      {},
      ep.token,
    )
  } catch (err) {
    process.stderr.write(
      `agentproto cron run: request failed: ${err instanceof Error ? err.message : String(err)}\n`,
    )
    return 1
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n")
    return 0
  }

  if (result["error"]) {
    process.stderr.write(
      `agentproto cron run: ${String(result["message"] ?? result["error"])}\n`,
    )
    return 1
  }
  if (result["fired"] === false) {
    const runningSession = typeof result["sessionId"] === "string" ? result["sessionId"] : undefined
    process.stdout.write(
      `\u2022 Job ${String(result["jobId"])} is already running` +
        `${runningSession ? ` (session ${runningSession})` : ""}; no new run was started.\n`,
    )
    return 0
  }
  const lr = result["result"] as Record<string, unknown> | undefined
  const ok      = lr?.["ok"]
  const summary = lr?.["summary"] ?? "(no output)"
  const sessionId = typeof result["sessionId"] === "string" ? result["sessionId"] : undefined
  process.stdout.write(
    `${ok ? "\u2713" : "\u2717"} Job ${String(result["jobId"])} fired${sessionId ? ` (session ${sessionId})` : ""}. Result: ${String(summary)}\n`,
  )
  return 0
}
