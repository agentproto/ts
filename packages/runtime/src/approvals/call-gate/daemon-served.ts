/**
 * Which harness tool is one the daemon itself serves for this session, and so already controls.
 *
 * Two things must agree, never one: the server the daemon MOUNTED for this session (read from the descriptor its
 * launch, resume or restart wrote: an entry whose ref is the daemon's own `/mcp` gateway and which speaks as this
 * session), and the name form the harness gives its tools (a table, `DAEMON_TOOL_FORMS`). A server name a caller
 * supplied is no proof: an entry named `agentproto` that points elsewhere is not a mount of the daemon, and a title
 * is not a name. A harness whose form is not in the table is never recognised: it keeps its own question.
 */

import { CALLER_SESSION_ID_HEADER } from "../../sessions/contract.js"
import { headerValue, pathCallerSessionId, queryCallerSessionId, speaksAs, targetsDaemonGateway } from "../../spawn/session-spawn/mcp-mounts.js"

export interface MountEntry { name: string; transport?: string; ref?: string; headers?: Record<string, string> }

/** The name servers the daemon mounted for `sessionId`: http entries on the daemon's own gateway that name this session. */
export function daemonMountNamesOf(mcpServers: readonly MountEntry[] | undefined, daemonMcpUrl: string | undefined, sessionId: string): string[] {
  if (daemonMcpUrl === undefined || mcpServers === undefined) return []
  const names: string[] = []
  for (const entry of mcpServers) {
    if (entry.transport !== "http" || typeof entry.ref !== "string" || entry.name.length === 0) continue
    if (!targetsDaemonGateway(entry.ref, daemonMcpUrl)) continue
    // The gateway must read this very session as the caller, and no carrier may name another one.
    const named = queryCallerSessionId(entry.ref) === sessionId || pathCallerSessionId(entry.ref) === sessionId || headerValue(entry.headers, CALLER_SESSION_ID_HEADER) === sessionId
    if (!named || !speaksAs(entry as never, sessionId)) continue
    names.push(entry.name)
  }
  return names
}

/** How a harness spells `<server>` and `<tool>` in the name of a tool it asks permission for. Verified forms only. */
const DAEMON_TOOL_FORMS: Readonly<Record<string, (name: string, servers: readonly string[]) => string | undefined>> = {
  // Claude Code names an MCP tool `mcp__<server>__<tool>` (the identity of the call, never the title).
  "claude-code": (name, servers) => {
    const hits: string[] = []
    for (const server of servers) {
      const prefix = `mcp__${server}__`
      if (!name.startsWith(prefix)) continue
      const tool = name.slice(prefix.length)
      // A daemon tool has no `__` in its name: more would read as another server whose name merely starts like ours.
      if (tool.length > 0 && !tool.includes("__")) hits.push(tool)
    }
    return hits.length === 1 ? hits[0] : undefined
  },
}

/** The daemon tool this prompt is about, or undefined (not the daemon's, a harness we cannot read, or any doubt). */
export function daemonToolOf(harness: string | undefined, toolName: string, servers: readonly string[]): string | undefined {
  if (harness === undefined || servers.length === 0) return undefined
  return DAEMON_TOOL_FORMS[harness]?.(toolName, servers)
}

/** The mounts of a session, as the call gate reads them. Installed once at boot, like the gate. */
let mountsOf: ((sessionId: string) => string[]) | undefined
export function installDaemonMounts(read: ((sessionId: string) => string[]) | undefined): void { mountsOf = read }
export const installedDaemonMounts = (): ((sessionId: string) => string[]) | undefined => mountsOf
