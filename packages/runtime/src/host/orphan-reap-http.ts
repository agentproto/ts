/**
 * `POST /host/orphans/reap` — the request handler, split out of `http-server.ts`
 * (whose size is capped by the runtime freeze). `http-server` does the auth
 * gate and body read, then calls this with the parsed body; this validates it,
 * builds a FRESH orphan attribution and runs {@link reapOrphans}.
 *
 * OPERATOR-ONLY: a request carrying a caller session id is refused, so an
 * escalation agent cannot start killing host processes.
 */

import { execFile } from "node:child_process"
import { jsonlLogger, MAX_STOP_GRACE_MS } from "../host/stop-process.js"
import { getProcessStatsService, type StatsSessionDescriptor } from "../host/process-stats.js"
import { defaultReapOrphansLogPath, reapOrphans } from "../host/reap-orphans.js"

/** The slice of a session descriptor the stats sampler reads. */
export interface ReapSessionRow {
  id: string
  pid?: number | null
  status: string
  adapterConfigDir?: string
  worktreePath?: string
  label?: string
  name?: string
  kind?: string
  adapterSlug?: string
}

export interface ReapOrphansRequestInput {
  body: Record<string, unknown>
  /** The attested caller session id, if any — a present value is refused. */
  callerSessionId?: string
  listSessions: () => readonly ReapSessionRow[]
  logPath?: string
}

export interface ReapOrphansHttpOutcome {
  status: number
  body: unknown
}

export async function handleReapOrphansRequest(
  input: ReapOrphansRequestInput,
): Promise<ReapOrphansHttpOutcome> {
  if (input.callerSessionId) {
    return {
      status: 403,
      body: {
        error: "operator_only",
        message: "orphan reap is an operator action: run `agentproto host reap-orphans` yourself",
      },
    }
  }
  const { body } = input
  if (body.apply !== undefined && typeof body.apply !== "boolean") {
    return { status: 400, body: { error: "invalid_apply", message: "apply must be a boolean" } }
  }
  const reason = typeof body.reason === "string" ? body.reason : ""
  const graceRaw = body.graceMs
  if (
    graceRaw !== undefined &&
    (typeof graceRaw !== "number" || !Number.isInteger(graceRaw) || graceRaw < 0 || graceRaw > MAX_STOP_GRACE_MS)
  ) {
    return {
      status: 400,
      body: { error: "invalid_grace", message: `graceMs must be an integer between 0 and ${MAX_STOP_GRACE_MS}` },
    }
  }
  let roots: number[] | undefined
  if (body.roots !== undefined) {
    if (!Array.isArray(body.roots) || body.roots.some(r => typeof r !== "number" || !Number.isInteger(r))) {
      return { status: 400, body: { error: "invalid_roots", message: "roots must be an array of integer pids" } }
    }
    roots = body.roots as number[]
  }
  const sessionsForStats = (): StatsSessionDescriptor[] =>
    input.listSessions().map(d => ({
      id: d.id,
      pid: d.pid ?? null,
      status: d.status,
      ...(d.adapterConfigDir ? { adapterConfigDir: d.adapterConfigDir } : {}),
      ...(d.worktreePath ? { worktreePath: d.worktreePath } : {}),
      ...(d.label ? { label: d.label } : {}),
      ...(typeof d.name === "string" ? { name: d.name } : {}),
      ...(d.kind ? { kind: d.kind } : {}),
      ...(d.adapterSlug ? { adapterSlug: d.adapterSlug } : {}),
    }))
  const result = await reapOrphans(
    {
      apply: body.apply === true,
      ...(roots !== undefined ? { roots } : {}),
      reason,
      by: "operator",
      ...(typeof graceRaw === "number" ? { graceMs: graceRaw } : {}),
    },
    {
      orphans: async fresh => {
        const report = await getProcessStatsService().report(sessionsForStats(), {
          detail: "full",
          ...(fresh ? { fresh: true } : {}),
        })
        return report.orphans
      },
      kill: (pid, signal) => {
        process.kill(pid, signal)
      },
      alive: pid => {
        try {
          process.kill(pid, 0)
          return true
        } catch (err) {
          return (err as NodeJS.ErrnoException).code === "EPERM"
        }
      },
      isZombie: pid =>
        new Promise(resolve => {
          execFile("ps", ["-o", "stat=", "-p", String(pid)], { timeout: 2000 }, (err, stdout) => {
            resolve(!err && stdout.trim().startsWith("Z"))
          })
        }),
      sleep: ms => new Promise(r => setTimeout(r, ms)),
      log: jsonlLogger(input.logPath ?? defaultReapOrphansLogPath()),
    },
  )
  return { status: result.ok ? 200 : result.message.includes("reason") ? 400 : 403, body: result }
}
