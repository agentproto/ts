/** One mint per start, delivered twice: on the daemon mount and in the token file. */

import type { AcpMcpServer } from "@agentproto/acp"

import { sessionTokenDeliverySafe, sessionTokensMinted, type SessionTokenMode } from "../../config/identity-defaults.js"
import { withSessionToken } from "../../spawn/session-spawn/mcp-mounts.js"
import { DAEMON_PID_ENV } from "../../operator-proof/client.js"
import { SESSION_ID_ENV } from "../env.js"
import { mintSessionToken, noteSessionTokenHandOver, revokeOtherSessionTokens, revokeSessionTokens } from "../credentials.js"
import { writeSessionTokenFile } from "./files.js"
import { SESSION_TOKEN_FILE_ENV } from "./shape.js"

export interface DeliveredSessionToken {
  /** The adapter's copy of the mounts (the daemon mount carries the token). */
  mcpServers: AcpMcpServer[] | undefined
  /** Env to assign LAST, with the identity variables. Empty when no file was written. */
  env: Record<string, string>
}

/**
 * Mint the session's token for this start and deliver it: on the daemon mount
 * (when there is one) and, when `configDir` is given, in an owner-only file
 * whose path is the only thing the child's env carries. Any earlier token of
 * the same session stops working (a lazy resume keeps its id). Delivers nothing
 * when the mode is `off`, the adapter is not one that receives its mounts in
 * memory, or there is no daemon URL to take the port from.
 */
export function deliverSessionToken(
  mcpServers: AcpMcpServer[] | undefined,
  opts: DeliverSessionTokenOptions,
): DeliveredSessionToken {
  const out = handOver(mcpServers, opts)
  // Noted after any revocation above, so a start that kept no token reads as "none handed over".
  noteSessionTokenHandOver(opts.sessionId, out.mcpServers !== mcpServers || Object.keys(out.env).length > 0)
  return { ...out, mcpServers: markStdioMounts(out.mcpServers, opts.sessionId) }
}

/**
 * A stdio server of the session is started by its harness, which may hand it a
 * trimmed environment: the identity variables are written on the mount itself,
 * so the server does not present the operator's proof. Only in a process a
 * daemon marked as its own.
 */
function markStdioMounts(mcpServers: AcpMcpServer[] | undefined, sessionId: string): AcpMcpServer[] | undefined {
  const pid = process.env[DAEMON_PID_ENV]
  if (pid !== String(process.pid) || !mcpServers?.some(s => s.transport === "stdio")) return mcpServers
  return mcpServers.map(s =>
    s.transport === "stdio" ? { ...s, env: { ...s.env, [SESSION_ID_ENV]: sessionId, [DAEMON_PID_ENV]: pid } } : s,
  )
}

interface DeliverSessionTokenOptions {
  mode: SessionTokenMode
  adapter: string | undefined
  sandbox?: unknown
  daemonMcpUrl: string | undefined
  sessionId: string
  configDir?: string | undefined
  cwd?: string | undefined
}

function handOver(
  mcpServers: AcpMcpServer[] | undefined,
  opts: DeliverSessionTokenOptions,
): DeliveredSessionToken {
  const none = { mcpServers, env: {} }
  if (!sessionTokensMinted(opts.mode) || !opts.daemonMcpUrl) return none
  if (!sessionTokenDeliverySafe(opts.adapter, opts.sandbox)) return none
  let token: string | undefined
  const mint = (sessionId: string): string => {
    if (token === undefined) {
      token = mintSessionToken(sessionId)
      revokeOtherSessionTokens(sessionId, token)
    }
    return token
  }
  const delivered = withSessionToken(mcpServers, { ...opts, mint })
  if (opts.configDir === undefined) return { mcpServers: delivered, env: {} }
  const raw = mint(opts.sessionId)
  const port = daemonPort(opts.daemonMcpUrl)
  const path =
    port === undefined
      ? undefined
      : writeSessionTokenFile({
          configDir: opts.configDir,
          ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
          content: { token: raw, sessionId: opts.sessionId, port },
        })
  // A token nobody can present is not kept: neither mount nor file.
  if (path === undefined && delivered === mcpServers) revokeSessionTokens(opts.sessionId)
  return { mcpServers: delivered, env: path === undefined ? {} : { [SESSION_TOKEN_FILE_ENV]: path } }
}

function daemonPort(url: string): number | undefined {
  try {
    const u = new URL(url)
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80
    return Number.isInteger(port) ? port : undefined
  } catch {
    return undefined
  }
}
