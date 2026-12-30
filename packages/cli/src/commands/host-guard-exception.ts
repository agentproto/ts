/**
 * `agentproto host guard-exception` - the operator lets one daemon session past
 * the command guard for a while. Writes the file the guard shim reads in the
 * agentproto home, bound to the pid the daemon records for that session.
 * Refused from inside a session; not a security boundary against a process
 * running as the same user that writes the file itself.
 */
import { spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { agentprotoHome } from "@agentproto/runtime/agentproto-home"
import { COMMAND_GUARD_EXCEPTIONS_DIR, type CommandGuardException } from "@agentproto/runtime/command-guard-env"
import { discoverDaemon, httpGetJson, printNoDaemonError } from "./_daemon-helpers.js"

const VERB = "agentproto host guard-exception"
const DEFAULT_MINUTES = 60
const MAX_MINUTES = 24 * 60

interface SessionRow {
  id: string
  pid: number | null
  alive?: boolean
}

export interface GuardExceptionDeps {
  home?: string
  env?: Record<string, string | undefined>
  now?: () => number
  /** Pids from this process upwards, null when they cannot be listed. */
  ancestors?: () => Set<number> | null
  /** The daemon's sessions; undefined once the reason it could not was printed. */
  sessions?: () => Promise<SessionRow[] | undefined>
}

function ancestorPids(): Set<number> | null {
  const ps = ["/bin/ps", "/usr/bin/ps"].find(p => existsSync(p))
  const r = ps ? spawnSync(ps, ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 5000 }) : undefined
  if (!r || r.status !== 0) return null
  const parent = new Map(r.stdout.trim().split("\n").map(line => line.trim().split(/\s+/).map(Number) as [number, number]))
  const out = new Set<number>()
  for (let pid = process.pid; pid > 1 && !out.has(pid); pid = parent.get(pid) ?? 0) out.add(pid)
  return out
}

async function daemonSessions(): Promise<SessionRow[] | undefined> {
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, VERB)
    return undefined
  }
  const { url, token } = report.found
  const body = await httpGetJson<{ sessions?: SessionRow[] }>(`${url}/sessions?includeCommands=true`, token ? { token } : {})
  return body.sessions ?? []
}

/** One line in the guard's own journal, next to its decisions. */
function journal(guardDir: string, now: number, decision: string, record: Record<string, unknown>): void {
  mkdirSync(guardDir, { recursive: true })
  appendFileSync(join(guardDir, "journal.jsonl"), JSON.stringify({ t: new Date(now).toISOString(), decision, ...record }) + "\n")
}

const fail = (code: number, message: string): number => {
  process.stderr.write(`${VERB}: ${message}\n`)
  return code
}

export async function runHostGuardException(args: readonly string[], deps: GuardExceptionDeps = {}): Promise<number> {
  let values: { session?: string; reason?: string; minutes?: string; revoke?: boolean }
  try {
    values = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        session: { type: "string" },
        reason: { type: "string" },
        minutes: { type: "string" },
        revoke: { type: "boolean" },
      },
    }).values
  } catch (err) {
    return fail(2, err instanceof Error ? err.message : String(err))
  }
  const sessionId = values.session ?? ""
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return fail(2, "--session <id> is required.")
  const guardDir = join(deps.home ?? agentprotoHome(), "command-guard")
  const dir = join(guardDir, COMMAND_GUARD_EXCEPTIONS_DIR)
  const now = deps.now?.() ?? Date.now()
  const file = join(dir, `${sessionId}.json`)
  if (values.revoke) {
    if (existsSync(file)) {
      rmSync(file, { force: true })
      journal(guardDir, now, "exception-revoked", { session: sessionId })
    }
    process.stdout.write(`Revoked the command guard exception of ${sessionId}.\n`)
    return 0
  }
  const reason = values.reason?.trim()
  if (!reason) return fail(2, "--reason <why> is required.")
  const minutes = Number(values.minutes ?? DEFAULT_MINUTES)
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) return fail(2, `--minutes must be 1 to ${MAX_MINUTES}.`)

  const operatorOnly = "only the operator grants an exception: run this from your own terminal, outside any daemon session."
  if ((deps.env ?? process.env).AGENTPROTO_SESSION_ID) return fail(1, operatorOnly)
  const sessions = await (deps.sessions ?? daemonSessions)()
  if (!sessions) return 1
  const above = (deps.ancestors ?? ancestorPids)()
  if (!above || sessions.some(s => s.alive !== false && s.pid !== null && above.has(s.pid))) return fail(1, operatorOnly)

  const session = sessions.find(s => s.id === sessionId)
  if (!session || session.alive === false) return fail(1, `no live session ${sessionId} on the daemon.`)
  if (!session.pid || session.pid <= 1) return fail(1, `session ${sessionId} has no local process to bind an exception to.`)

  const expiresAt = new Date(now + minutes * 60_000).toISOString()
  const exception: CommandGuardException = { sessionId, pid: session.pid, reason, expiresAt }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(exception) + "\n", { mode: 0o600 })
  journal(guardDir, now, "exception-granted", { session: sessionId, pid: session.pid, reason: reason.slice(0, 200), expiresAt })
  process.stdout.write(`Command guard exception for ${sessionId} until ${expiresAt}.\n`)
  return 0
}
