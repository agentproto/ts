/**
 * Prints the bearer token of the daemon on a port, for a shell step: the daemon's own registry entry first, the workspace
 * `runtime.json` as the fallback of an older daemon (see daemon-token.mjs). Exit 0 with the token on stdout, or exit 1 with
 * nothing on stdout while no valid token exists yet (the caller keeps waiting, within its own limit).
 *
 * Usage: node print-daemon-token.mjs --port <port> --workspace-file <path to runtime.json> [--pid <expected pid>]
 * The registry is read from `$AGENTPROTO_HOME/daemons`, else `$HOME/.agentproto/daemons`.
 */
import { pickDaemonToken, registryDirFor } from "./daemon-token.mjs"

const args = process.argv.slice(2)
const value = (flag) => {
  const at = args.indexOf(flag)
  return at >= 0 ? args[at + 1] : undefined
}
const port = Number(value("--port"))
const runtimeJsonPath = value("--workspace-file")
const pid = value("--pid")
if (!Number.isInteger(port) || port <= 0 || !runtimeJsonPath) {
  console.error("usage: print-daemon-token.mjs --port <port> --workspace-file <runtime.json> [--pid <pid>]")
  process.exit(2)
}
const token = await pickDaemonToken({ port, registryDir: registryDirFor(process.env), runtimeJsonPath, ...(pid ? { expectedPid: Number(pid) } : {}) })
if (!token) process.exit(1)
process.stdout.write(token)
