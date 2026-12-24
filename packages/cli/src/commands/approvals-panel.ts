/**
 * `agentproto approvals panel [--print]`
 *
 * Opens the approvals panel in the operator's browser with a one-time code
 * (valid 60 seconds) that lets its "Rules" tab read the rules for 15 minutes.
 * The code is asked of the daemon with this machine's operator proof
 * (`POST /approvals/rules/grant`) and rides in the address's fragment, which a
 * browser never sends to a server. It is shown only when the browser could not
 * be opened, or when `--print` asks for it. The command refuses inside an agent
 * session: the rules are read by the operator, from their own terminal.
 */

import { openInBrowserChecked } from "../lib/open-browser-checked.js"
import { daemonFetch, discoverDaemon, describeDaemonError, printNoDaemonError, formatHttpError, type DaemonDiscoveryReport } from "./_daemon-helpers.js"

const PANEL_APP_ID = "@agentproto/approvals"

const USAGE = `agentproto approvals panel — open the approvals panel with its Rules tab

Usage:
  agentproto approvals panel [--print]

Opens the panel in your browser. The Rules tab can read the rules for 15
minutes; a reload of the page needs this command again. The address carries a
one-time code that is valid for 60 seconds and works once.

  --print   do not open a browser: print the address (with its code) instead

Run it from your own terminal: it is refused inside an agent session.
`

export interface PanelDeps {
  env: NodeJS.ProcessEnv
  out(text: string): void
  err(text: string): void
  /** The whole discovery report: the live daemon, and the stale runtime files it walked past. */
  discover(): Promise<DaemonDiscoveryReport>
  /** Asks the daemon for a code. Resolves to the HTTP status and the body text. */
  grant(url: string, token: string | undefined): Promise<{ status: number; body: string }>
  /** True when a browser was started on `address`. */
  open(address: string): Promise<boolean>
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"])

const realDeps = (): PanelDeps => ({
  env: process.env,
  out: t => void process.stdout.write(t),
  err: t => void process.stderr.write(t),
  discover: () => discoverDaemon(),
  grant: async (url, token) => {
    // No body: the proof is signed for an empty one.
    const res = await daemonFetch(`${url}/approvals/rules/grant`, { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} })
    return { status: res.status, body: await res.text() }
  },
  open: openInBrowserChecked,
})

const fail = (deps: PanelDeps, msg: string): number => {
  deps.err(`agentproto approvals panel: ${msg}\n`)
  return 2
}

export async function runApprovalsPanel(args: readonly string[], over: Partial<PanelDeps> = {}): Promise<number> {
  const deps = { ...realDeps(), ...over }
  if (args.includes("--help") || args.includes("-h")) {
    deps.out(USAGE)
    return 0
  }
  const unknown = args.filter(a => a !== "--print")
  if (unknown.length > 0) return fail(deps, `unknown argument "${unknown[0]}".\n\n${USAGE}`)
  // Before any call: the rules are the operator's, not a session's.
  if ((deps.env.AGENTPROTO_SESSION_ID ?? "") !== "") {
    return fail(deps, "this command is for the operator and is refused inside an agent session. Run it from your own terminal.")
  }
  const report = await deps.discover()
  const endpoint = report.found
  if (!endpoint) {
    printNoDaemonError(report, "agentproto approvals panel", deps.err)
    return 2
  }
  let base: URL
  try {
    base = new URL(endpoint.url)
  } catch {
    return fail(deps, "the daemon's address is not a valid URL.")
  }
  if (!LOOPBACK.has(base.hostname)) return fail(deps, "the panel is opened from the machine the daemon runs on, at its local address.")
  let answer: { status: number; body: string }
  try {
    answer = await deps.grant(base.origin, endpoint.token)
  } catch (err) {
    return fail(deps, describeDaemonError(err instanceof Error ? err.message : String(err)))
  }
  if (answer.status < 200 || answer.status >= 300) {
    if (answer.status === 403) return fail(deps, "the daemon did not accept this machine's operator credential for this request. Run the command from your own terminal, as the user the daemon runs as.")
    if (answer.status === 404) return fail(deps, "this daemon is too old to give the Rules tab a code: update it, then run the command again.")
    if (answer.status === 429) return fail(deps, "codes are still waiting to be used: try again in a minute.")
    return fail(deps, describeDaemonError(formatHttpError(answer.status, answer.body).message))
  }
  let code: string
  try {
    const parsed = JSON.parse(answer.body) as { code?: unknown }
    if (typeof parsed.code !== "string" || parsed.code === "") throw new Error("no code")
    code = parsed.code
  } catch {
    return fail(deps, "the daemon's answer carries no code.")
  }
  // The address goes to the usual host, which redirects the page to the panel's own origin. The redirect names no fragment, so the browser
  // keeps this one (RFC 9110 §10.2.2: a `Location` without a fragment inherits the one of the request's URI). Worth one look in Safari.
  const address = `${base.origin}/apps/${encodeURIComponent(PANEL_APP_ID)}/ui#code=${code}`
  if (args.includes("--print")) {
    deps.out(`${address}\n`)
    deps.err("This address works once, for 60 seconds. Its Rules tab reads for 15 minutes; a reload needs the command again.\n")
    return 0
  }
  if (await deps.open(address)) {
    deps.out("Opened the approvals panel in your browser. Its Rules tab reads for 15 minutes; a reload needs this command again.\n")
    return 0
  }
  deps.out(`The browser did not open. Open this address within 60 seconds (it works once):\n${address}\n`)
  return 0
}
