/**
 * `agentproto host reap-orphans` — the safe, operator-driven way to relieve a
 * host of ORPHANS: agentproto-owned processes (a dead session's adapter-config
 * dir / worktree in their argv, or an `AGENTPROTO_SESSION_ID` marker in their
 * environment) that now hang off pid 1 and belong to no live session.
 *
 * `host stop-process` refuses these by design ("descendant of a live session"),
 * so before this verb nothing could stop them. This one never kills blind:
 *
 *   1. a dry run (the default) lists the plan the daemon's own attribution
 *      reports — root pid, pids, command, age, CPU, and why it is an orphan;
 *   2. `--apply` REQUIRES `--reason` and one `--pid` per root you read in that
 *      plan (the whitelist); the daemon re-checks each root against a FRESH
 *      attribution right before signalling, so a process claimed by a live
 *      session meanwhile is refused, not killed;
 *   3. SIGTERM to the group first, SIGKILL after `--grace` for survivors; every
 *      attempt is logged (~/.agentproto/host-reap-orphans.log).
 *
 * OPERATOR-ONLY: the daemon refuses the route for a caller session, so an
 * agent cannot run it.
 *
 * Exit: 0 done/clear, 3 refused, 2 daemon unavailable, 64 bad usage.
 */
import { parseArgs } from "node:util"
import { discoverDaemon, httpPostJson, printNoDaemonError } from "./_daemon-helpers.js"
import { formatBytes, formatCpu, formatElapsed } from "./sessions-stats.js"

export const REAP_ORPHANS_USAGE = `Usage:
  agentproto host reap-orphans [--json]
  agentproto host reap-orphans --apply --pid <pid> [--pid <pid>...] --reason <text> [--grace <ms>]

List the agentproto-owned orphan processes the daemon attributes to a session
that is gone (dead session's adapter-config dir / worktree in their command
line, or an AGENTPROTO_SESSION_ID marker in their environment). Dry run by
default; nothing is signalled.

  --apply           stop the whitelisted roots (re-checked fresh first)
  --pid <pid>       a root pid from the dry-run plan; repeat per root (required with --apply)
  --reason <text>   why (required with --apply, at most 500 characters)
  --grace <ms>      delay before SIGKILL (default 5000)
  --json            print the daemon's answer as JSON

Exit: 0 done or nothing to do, 3 refused, 2 daemon unavailable, 64 bad usage.
`

const EXIT_REFUSED = 3
const EXIT_USAGE = 64

interface ReapCandidate {
  rootPid: number
  pids: number[]
  command: string
  elapsedSec: number
  cpuPercent: number
  rssBytes: number
  reason: string
  sessionHint?: string
}

interface ReapAnswer {
  ok: boolean
  applied: boolean
  candidates: ReapCandidate[]
  outcomes?: Array<{ rootPid: number; pids: number[]; signal: string; exited: boolean }>
  refusals?: Array<{ rootPid: number; code: string; message: string }>
  message: string
}

/** Pull the daemon's JSON answer out of an `HTTP <status>: <body>` error. */
export function reapAnswerFromHttpError(err: unknown): ReapAnswer | undefined {
  const msg = err instanceof Error ? err.message : String(err)
  const m = /^HTTP (\d{3}): ([\s\S]*)$/.exec(msg)
  if (!m) return undefined
  try {
    const body = JSON.parse(m[2]!) as Partial<ReapAnswer>
    if (typeof body.message === "string" && typeof body.ok === "boolean") return body as ReapAnswer
  } catch {
    // not the route's JSON
  }
  return undefined
}

function renderPlan(candidates: readonly ReapCandidate[]): string {
  if (candidates.length === 0) return "no agentproto orphan is running\n"
  const lines = [
    `${candidates.length} agentproto orphan group(s):`,
    "  PID      PIDS           CPU     MEM      AGE       COMMAND / WHY",
  ]
  for (const c of candidates) {
    const hint = c.sessionHint ? ` (session ${c.sessionHint})` : ""
    lines.push(
      `  ${String(c.rootPid).padEnd(8)} ${c.pids.join(",").padEnd(14)} ` +
        `${formatCpu(c.cpuPercent).padStart(6)}  ${formatBytes(c.rssBytes).padStart(7)}  ` +
        `${formatElapsed(c.elapsedSec).padStart(7)}  ${c.command} — ${c.reason}${hint}`,
    )
  }
  lines.push("", "Dry run: nothing signalled. To stop one: --apply --pid <root> --reason <text>")
  return lines.join("\n") + "\n"
}

export async function runHostReapOrphans(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(REAP_ORPHANS_USAGE)
    return 0
  }
  let values: Record<string, unknown>
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: false,
      strict: true,
      options: {
        apply: { type: "boolean" },
        pid: { type: "string", multiple: true },
        reason: { type: "string" },
        grace: { type: "string" },
        json: { type: "boolean" },
      },
    })
    values = parsed.values
  } catch (err) {
    process.stderr.write(`agentproto host reap-orphans: ${err instanceof Error ? err.message : String(err)}\n`)
    return EXIT_USAGE
  }
  const usage = (msg: string): number => {
    process.stderr.write(`agentproto host reap-orphans: ${msg}\n\n${REAP_ORPHANS_USAGE}`)
    return EXIT_USAGE
  }
  const apply = values.apply === true
  const rawPids = (values.pid as string[] | undefined) ?? []
  const roots: number[] = []
  for (const raw of rawPids) {
    if (!/^\d+$/.test(raw)) return usage(`--pid expects a numeric pid, got "${raw}"`)
    roots.push(Number(raw))
  }
  const reason = typeof values.reason === "string" ? values.reason.trim() : ""
  let graceMs: number | undefined
  if (values.grace !== undefined) {
    graceMs = Number(values.grace)
    if (!Number.isInteger(graceMs) || graceMs < 0 || graceMs > 60_000) return usage("--grace expects 0 to 60000 ms")
  }
  if (apply) {
    if (roots.length === 0) return usage("--apply needs at least one --pid from the dry-run plan")
    if (!reason) return usage("--apply needs --reason")
  }

  const found = (await discoverDaemon()).found
  if (!found) {
    printNoDaemonError({ found: null, stale: [] }, "agentproto host reap-orphans")
    return 2
  }
  const body = {
    apply,
    ...(apply ? { roots, reason } : {}),
    ...(graceMs !== undefined ? { graceMs } : {}),
  }
  let answer: ReapAnswer
  try {
    answer = await httpPostJson<ReapAnswer>(`${found.url}/host/orphans/reap`, body, found.token)
  } catch (err) {
    const refused = reapAnswerFromHttpError(err)
    if (!refused) {
      process.stderr.write(`agentproto host reap-orphans: ${err instanceof Error ? err.message : String(err)}\n`)
      return 2
    }
    answer = refused
  }
  if (values.json === true) {
    process.stdout.write(JSON.stringify(answer, null, 2) + "\n")
  } else if (!apply) {
    process.stdout.write(renderPlan(answer.candidates))
  } else if (answer.ok) {
    const done = answer.outcomes ?? []
    process.stdout.write(
      `${answer.message}\n` +
        done
          .map(o => `  root ${o.rootPid}: ${o.signal} → ${o.exited ? "stopped" : "still running"} (pids ${o.pids.join(",")})`)
          .join("\n") +
        "\n",
    )
  } else {
    process.stderr.write(`${answer.message}\n`)
    for (const r of answer.refusals ?? []) process.stderr.write(`  refused ${r.rootPid} (${r.code}): ${r.message}\n`)
  }
  return answer.ok ? 0 : EXIT_REFUSED
}
