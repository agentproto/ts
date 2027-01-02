/**
 * `agentproto approvals propose <rules.json>`
 *
 * Opens a request to set the whole `approvals.rules` block from a file, and prints its id. It writes no rule: only
 * `agentproto approvals confirm <id>` (or the owner's answer) does. For the operator at a real terminal, never for an agent session.
 */

import { readFile, stat } from "node:fs/promises"

import { insideDaemonSession, startedByDaemon } from "@agentproto/runtime/operator-credential"

import { plain } from "../util/plain-text.js"
import { daemonFetch, discoverDaemon, describeDaemonError, printNoDaemonError, formatHttpError, type DaemonDiscoveryReport } from "./_daemon-helpers.js"

const USAGE = `agentproto approvals propose — propose a set of approval rules, to be confirmed

Usage:
  agentproto approvals propose <rules.json> [--reason <text>]

The file holds the whole approvals.rules block: { "defaults"?, "groups"?, "agents"? }.
It opens one request and prints its id. Nothing is written until you confirm it:

  agentproto approvals confirm <id>

It needs a real terminal and is refused inside an agent session.
`

export interface ProposeDeps {
  env: NodeJS.ProcessEnv
  out(text: string): void
  err(text: string): void
  interactive(): boolean
  read(path: string): Promise<string>
  discover(): Promise<DaemonDiscoveryReport>
  post(base: string, token: string | undefined, path: string, body: unknown): Promise<{ status: number; body: string }>
}

const FILE_MAX = 65_536
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"])

const realDeps = (): ProposeDeps => ({
  env: process.env,
  out: t => void process.stdout.write(t),
  err: t => void process.stderr.write(t),
  interactive: () => process.stdin.isTTY === true && process.stdout.isTTY === true,
  read: async path => {
    const info = await stat(path)
    if (!info.isFile() || info.size > FILE_MAX) throw new Error(`not a file of at most ${FILE_MAX} bytes`)
    return readFile(path, "utf8")
  },
  discover: () => discoverDaemon(),
  post: async (base, token, path, body) => {
    const headers: Record<string, string> = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }
    const res = await daemonFetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) })
    return { status: res.status, body: await res.text() }
  },
})

const fail = (deps: ProposeDeps, msg: string): number => {
  deps.err(`agentproto approvals propose: ${plain(msg)}\n`)
  return 2
}
const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

export async function runApprovalsPropose(args: readonly string[], over: Partial<ProposeDeps> = {}): Promise<number> {
  const deps = { ...realDeps(), ...over }
  if (args.includes("--help") || args.includes("-h")) {
    deps.out(USAGE)
    return 0
  }
  const files: string[] = []
  let reason: string | undefined
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--reason" && args[i + 1] !== undefined) reason = args[++i]
    else if (a.startsWith("-")) return fail(deps, `unknown or incomplete option "${a}".\n\n${USAGE}`)
    else files.push(a)
  }
  const [file] = files
  if (file === undefined || files.length > 1) return fail(deps, `give one file holding the rules.\n\n${USAGE}`)
  // Before anything is read or called: rules are proposed by the operator here, not by a session (an agent has `approval_rules_propose`).
  if (insideDaemonSession(deps.env) || startedByDaemon(deps.env) || (deps.env.AGENTPROTO_SESSION_TOKEN_FILE ?? "") !== "") {
    return fail(deps, "this command is for the operator and is refused inside an agent session. Run it from your own terminal.")
  }
  if (!deps.interactive()) return fail(deps, "this command needs a real terminal.")
  let rules: unknown
  try { rules = JSON.parse(await deps.read(file)) } catch (err) { return fail(deps, `the rules file cannot be read as JSON: ${reasonOf(err)}`) }
  const report = await deps.discover()
  const endpoint = report.found
  if (!endpoint) {
    printNoDaemonError(report, "agentproto approvals propose", deps.err)
    return 2
  }
  let base: URL
  try { base = new URL(endpoint.url) } catch { return fail(deps, "the daemon's address is not a valid URL.") }
  if (!LOOPBACK.has(base.hostname)) return fail(deps, "rules are proposed from the machine the daemon runs on, at its local address.")
  let answer: { status: number; body: string }
  try {
    answer = await deps.post(base.origin, endpoint.token, "/approvals/rules/request", { rules, ...(reason !== undefined ? { reason } : {}) })
  } catch (err) { return fail(deps, describeDaemonError(reasonOf(err))) }
  if (answer.status === 403) return fail(deps, "the daemon did not accept this machine's operator credential. Run the command from your own terminal, as the user the daemon runs as.")
  if (answer.status < 200 || answer.status >= 300) return fail(deps, describeDaemonError(formatHttpError(answer.status, answer.body).message))
  let id: unknown
  try { id = (JSON.parse(answer.body) as { id?: unknown }).id } catch { id = undefined }
  if (typeof id !== "string" || !/^apr_[A-Za-z0-9]{1,64}$/.test(id)) return fail(deps, "the daemon's answer names no request.")
  deps.out(`${id}\nNothing is written yet. Read it whole and answer it with: agentproto approvals confirm ${id}\n`)
  return 0
}
