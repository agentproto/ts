/**
 * `agentproto approvals routing <ls|get|set|unset|explain> [args]`
 * `agentproto approvals panel [--print]` (see `approvals-panel.ts`), `agentproto approvals propose <file>` (see `approvals-propose.ts`) and `agentproto approvals confirm <id>` (see `approvals-confirm.ts`)
 *
 * The operator's path to `approvals.routing` (the delivery half of a
 * target's approval setting, `@agentproto/runtime`'s
 * `reach/approval-routing.ts`). Reads go over the daemon's GET routes; a
 * write goes over the daemon's token-gated operator route
 * `POST /approvals/routing/<target>` — never `config_set` (the key is
 * deliberately not writable there) and never an MCP tool (a session must
 * never move where its own approvals are delivered).
 *
 *   ls      [--json] [--principal <p>]        the whole table (one block
 *                                            per principal), validated
 *   get     <target> [--principal <p>]        one stored line
 *   set     <target> [--channels <a,b>]       set (or merge) one line's
 *           [--urgency low|normal|high]       fields; every write
 *           [--ttl <ms>]                      re-validates the WHOLE table
 *           [--on-undelivered wait|deny]      (channels refused on a target
 *           [--principal <p>]                 pinned bypass; a channel
 *                                             absent from the route is a
 *                                             warning and is dropped)
 *   unset   <target> [--principal <p>]        remove one line
 *   explain <target> [--principal <p>]        how the daemon resolves it:
 *                                             the line, the priority level,
 *                                             the resolved channels
 *
 * Targets use the same keys as `tools.modes`: `app:<appId>/<toolId>`,
 * `action:<action>` or a trailing-`*` prefix, plus the reserved `default`.
 */

import { parseArgs } from "node:util"
import { runApprovalsConfirm } from "./approvals-confirm.js"
import { runApprovalsPropose } from "./approvals-propose.js"
import { runApprovalsSecureWebhook } from "./approvals-secure-webhook.js"
import { runApprovalsPanel } from "./approvals-panel.js"
import {
  discoverDaemon,
  printNoDaemonError,
  httpGetJson,
  httpPostJson,
  describeDaemonError,
  DAEMON_ENTRY_PATH,
} from "./_daemon-helpers.js"

const USAGE = `agentproto approvals — the approvals panel, and where the daemon delivers an approval

Usage:
  agentproto approvals panel   [--print]
  agentproto approvals propose <rules.json> [--reason <text>]
  agentproto approvals confirm <id>
  agentproto approvals secure-webhook [slug]
  agentproto approvals routing ls      [--json] [--principal <p>]
  agentproto approvals routing get     <target> [--principal <p>] [--json]
  agentproto approvals routing set     <target> [--channels <a,b>]
                                       [--urgency low|normal|high]
                                       [--ttl <ms>]
                                       [--on-undelivered wait|deny]
                                       [--principal <p>] [--json]
  agentproto approvals routing unset   <target> [--principal <p>] [--json]
  agentproto approvals routing explain <target> [--principal <p>] [--action <a>] [--json]

Targets:
  "app:<appId>/<toolId>"  one app-bundled tool
  "action:<action>"       every tool declared as performing that action
  a trailing-* prefix     every target under the prefix ("app:crm/*")
  "default"               the principal's global fallback

Fields:
  --channels        ids of entries in reach.routes.<principal>, comma
                    separated ("owner-tg,owner-webhook"). Absent from the
                    route: warned and dropped, not refused.
  --urgency         low | normal | high
  --ttl             how long the decision stays deliverable, in ms
  --on-undelivered  wait (default) keeps the approval open; deny fails it

Every write re-validates the WHOLE table the way a boot does. A write is
refused when its target is pinned "bypass" in tools.modes (such a call asks
no decision), when the target is not a target id, or when the table would
be malformed. Writes require the daemon's bearer token, which the CLI
discovers the same way every mutating verb does.

Examples:
  agentproto approvals routing explain app:crm/send_mail
  agentproto approvals routing set app:crm/send_mail --channels owner-tg --urgency high
  agentproto approvals routing unset app:crm/send_mail
  agentproto approvals routing ls --json
`

interface ExplainResult {
  principal: string
  target: string
  matchedKey?: string
  source: string
  resolved: {
    channels: string[]
    channelsFixed?: true
    urgency?: string
    ttlMs?: number
    onUndelivered: string
  }
  fields?: {
    channels?: { source: string; matchedKey?: string }
    urgency?: { source: string; matchedKey?: string }
    ttlMs?: { source: string; matchedKey?: string }
    onUndelivered?: { source: string; matchedKey?: string }
  }
  warnings?: readonly string[]
}

type StoredLine = { channels?: string[]; urgency?: string; ttlMs?: number; onUndelivered?: string }

/** The flags `get|set|unset|explain` take. */
interface RoutingFlags {
  channels?: string
  urgency?: string
  ttl?: string
  "on-undelivered"?: string
  action?: string
  json?: boolean
  principal?: string
}

const fail = (msg: string): number => {
  process.stderr.write(`agentproto approvals routing: ${describeDaemonError(msg)}\n`)
  return 2
}

const writeHint = (msg: string): number => {
  const m = /^HTTP 401/.exec(msg)
  if (m) {
    return fail(
      "the daemon refused the write (401): its bearer token is missing or stale on this endpoint. " +
        `Re-discover the daemon (its entry: ${DAEMON_ENTRY_PATH}) or set AGENTPROTO_DAEMON_TOKEN.`,
    )
  }
  return fail(msg)
}

async function discover(): Promise<{ url: string; token?: string } | null> {
  const report = await discoverDaemon()
  return report.found
}

export async function runApprovals(args: readonly string[]): Promise<number> {
  if (args.length === 0) {
    process.stdout.write(USAGE)
    return 2
  }
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }
  if (args[0] === "panel") return runApprovalsPanel(args.slice(1))
  if (args[0] === "propose") return runApprovalsPropose(args.slice(1))
  if (args[0] === "confirm") return runApprovalsConfirm(args.slice(1))
  if (args[0] === "secure-webhook") return runApprovalsSecureWebhook(args.slice(1))
  if (args[0] !== "routing") {
    process.stderr.write(`agentproto approvals: unknown subcommand "${args[0]}". The subcommands are "panel", "propose", "confirm", "secure-webhook" and "routing".\n`)
    return 2
  }
  const rest = args.slice(1)
  const sub = rest[0]
  const endpoint = await discover()
  if (!endpoint) {
    printNoDaemonError(await discoverDaemon(), "agentproto approvals routing")
    return 2
  }
  const principalFlag = readPrincipal(rest)

  switch (sub) {
    case "ls": {
      const jsonMode = rest.includes("--json")
      let body: { routing: Record<string, Record<string, StoredLine>>; warnings?: string[] }
      try {
        body = await httpGetJson(`${endpoint.url}/approvals/routing${principalFlag ? `?principal=${encodeURIComponent(principalFlag)}` : ""}`)
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err))
      }
      printWarnings(body.warnings)
      if (jsonMode) {
        process.stdout.write(`${JSON.stringify(body.routing, null, 2)}\n`)
        return 0
      }
      printRoutingTable(body.routing)
      return 0
    }
    case "get":
    case "set":
    case "unset":
    case "explain":
      return runWriteOrRead(sub, endpoint, rest, principalFlag)
    default:
      process.stderr.write(`agentproto approvals routing: unknown sub-verb "${sub}".\n\n${USAGE}`)
      return 2
  }
}

/** `get <target>`, `set <target> …`, `unset <target>`, `explain <target>`:
 *  one shared parseArgs pass, the sub-verb only shapes the request body. */
async function runWriteOrRead(
  sub: "get" | "set" | "unset" | "explain",
  endpoint: { url: string; token?: string },
  rest: readonly string[],
  principalFlag: string | undefined,
): Promise<number> {
  let values: RoutingFlags
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: [...rest.slice(1)],
      strict: true,
      allowPositionals: true,
      options: {
        channels: { type: "string" },
        urgency: { type: "string" },
        ttl: { type: "string" },
        "on-undelivered": { type: "string" },
        action: { type: "string" },
        json: { type: "boolean" },
        principal: { type: "string" },
      },
    })
    values = parsed.values
    positionals = parsed.positionals
  } catch (err) {
    process.stderr.write(`agentproto approvals routing ${sub}: ${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`)
    return 2
  }
  const target = positionals[0]
  if (!target || positionals.length > 1) {
    process.stderr.write(`agentproto approvals routing ${sub}: exactly one <target> positional.\n\n${USAGE}`)
    return 2
  }
  const principal = values.principal ?? principalFlag
  const encoded = encodeURIComponent(target)
  const principalQuery = principal ? `principal=${encodeURIComponent(principal)}` : ""

  if (sub === "get") {
    const q = principalQuery ? `?${principalQuery}` : ""
    let body: { routing: Record<string, Record<string, StoredLine>> }
    try {
      body = await httpGetJson(`${endpoint.url}/approvals/routing${q}`)
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
    const line = body.routing[principal ?? "owner"]?.[target]
    if (values.json) {
      process.stdout.write(`${JSON.stringify(line ?? null, null, 2)}\n`)
      return 0
    }
    if (!line) {
      process.stdout.write(`${target}: no line (falls back down the ladder)\n`)
      return 0
    }
    process.stdout.write(`${target} ${describeLine(line)}\n`)
    return 0
  }

  if (sub === "set") {
    const body: Record<string, unknown> = { ...(principal ? { principal } : {}) }
    if (values.channels !== undefined) {
      body.channels = values.channels.split(",").map(c => c.trim()).filter(c => c !== "")
    }
    if (values.urgency !== undefined) body.urgency = values.urgency
    if (values.ttl !== undefined) {
      const ttl = Number(values.ttl)
      if (!Number.isInteger(ttl) || ttl <= 0) {
        process.stderr.write(`agentproto approvals routing set: --ttl expects a positive integer of milliseconds, got "${values.ttl}".\n`)
        return 2
      }
      body.ttlMs = ttl
    }
    if (values["on-undelivered"] !== undefined) body.onUndelivered = values["on-undelivered"]
    try {
      const result = await httpPostJson<{ line?: StoredLine; warnings?: string[] }>(
        `${endpoint.url}/approvals/routing/${encoded}`,
        body,
        endpoint.token,
      )
      printWarnings(result.warnings)
      if (values.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        return 0
      }
      process.stdout.write(`${target} ${result.line ? describeLine(result.line) : "(no line remains)"}\n`)
      return 0
    } catch (err) {
      return writeHint(err instanceof Error ? err.message : String(err))
    }
  }

  if (sub === "unset") {
    try {
      const result = await httpPostJson<{ warnings?: string[] }>(
        `${endpoint.url}/approvals/routing/${encoded}`,
        { unset: true, ...(principal ? { principal } : {}) },
        endpoint.token,
      )
      printWarnings(result.warnings)
      if (values.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        return 0
      }
      process.stdout.write(`${target} unset\n`)
      return 0
    } catch (err) {
      return writeHint(err instanceof Error ? err.message : String(err))
    }
  }

  // explain
  const params = new URLSearchParams()
  if (principal) params.set("principal", principal)
  if (values.action) params.set("action", values.action)
  const q = params.size > 0 ? `?${params.toString()}` : ""
  let result: ExplainResult
  try {
    result = await httpGetJson(`${endpoint.url}/approvals/routing/explain/${encoded}${q}`)
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  }
  process.stdout.write(`${target} -> ${result.source}${result.matchedKey ? ` (${result.matchedKey})` : ""}\n`)
  const r = result.resolved
  // Empty channels read two ways: an explicit [] pins the session chat
  // surface only, while no line fixing any channel (`channelsFixed`
  // absent) falls back to the whole owner route.
  const channelsLabel =
    r.channelsFixed === true
      ? r.channels.length > 0
        ? r.channels.join(",")
        : "(session chat surface only)"
      : "(whole owner route fallback)"
  process.stdout.write(
    `  channels=${channelsLabel}` +
      `${r.urgency !== undefined ? ` urgency=${r.urgency}` : ""}` +
      `${r.ttlMs !== undefined ? ` ttlMs=${r.ttlMs}` : ""}` +
      ` onUndelivered=${r.onUndelivered}\n`,
  )
  const f = result.fields
  if (f) {
    const fixers = (["channels", "urgency", "ttlMs", "onUndelivered"] as const)
      .map(field => {
        const by = f[field]
        return by === undefined ? undefined : `${field}<-${by.source}${by.matchedKey ? `(${by.matchedKey})` : ""}`
      })
      .filter(x => x !== undefined)
      .join(" ")
    if (fixers.length > 0) process.stdout.write(`  fixed by: ${fixers}\n`)
  }
  printWarnings(result.warnings)
  return 0
}

function readPrincipal(rest: readonly string[]): string | undefined {
  const idx = rest.indexOf("--principal")
  const value = idx >= 0 ? rest[idx + 1] : undefined
  return value !== undefined ? value : undefined
}

function printRoutingTable(routing: Record<string, Record<string, StoredLine>>): void {
  const principals = Object.keys(routing).sort()
  if (principals.length === 0) {
    process.stdout.write("no routing line; every approval falls back to the whole owner route\n")
    return
  }
  for (const principal of principals) {
    process.stdout.write(`${principal}:\n`)
    const keys = Object.keys(routing[principal] ?? {}).sort()
    for (const key of keys) {
      process.stdout.write(`  ${key} ${describeLine(routing[principal]![key] ?? {})}\n`)
    }
  }
}

function describeLine(line: StoredLine): string {
  const parts: string[] = []
  if (line.channels !== undefined) parts.push(`channels=${line.channels.join(",")}`)
  if (line.urgency !== undefined) parts.push(`urgency=${line.urgency}`)
  if (line.ttlMs !== undefined) parts.push(`ttlMs=${line.ttlMs}`)
  if (line.onUndelivered !== undefined) parts.push(`onUndelivered=${line.onUndelivered}`)
  return parts.join(" ")
}

function printWarnings(warnings: unknown): void {
  for (const w of Array.isArray(warnings) ? warnings : []) {
    process.stderr.write(`warning: ${String(w)}\n`)
  }
}
