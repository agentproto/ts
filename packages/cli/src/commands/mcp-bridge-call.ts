import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import type { CallToolRequest } from "@modelcontextprotocol/sdk/types.js"
import { bridgeCallerUrl, stampOrigin } from "./mcp-bridge.logic.js"
import { createForwardGuard, daemonTargetExplicit, isReadOnlyTool, refusedToolResult } from "../daemon-target.js"

const guards = new Map<string, ReturnType<typeof createForwardGuard>>()

/** The foreign-home guard of one bridge target. The bridge's own `AGENTPROTO_MCP_URL` names its daemon, so it counts as an explicit target here. */
function guardOf(baseUrl: string): ReturnType<typeof createForwardGuard> {
  let guard = guards.get(baseUrl)
  if (guard === undefined) {
    const named = (process.env.AGENTPROTO_MCP_URL ?? "").trim() !== ""
    guard = createForwardGuard(baseUrl, { verb: "mcp-bridge", explicit: named || daemonTargetExplicit() })
    guards.set(baseUrl, guard)
  }
  return guard
}

/** Use a request-local connection for a host-attested chat. Reusing the root
 * client (or mutating its URL) loses identity or races concurrent chats. The
 * daemon is stateless; the external inbox is keyed by the stable chat id. */
export async function forwardBridgeTool(
  rootClient: Client,
  baseUrl: string,
  params: CallToolRequest["params"],
  hostName?: string,
) {
  const refusal = await guardOf(baseUrl)(await isReadOnlyTool(rootClient, params.name))
  if (refusal !== undefined) return refusedToolResult(refusal)
  const stamped = stampOrigin(params, hostName)
  const callerUrl = bridgeCallerUrl(baseUrl, params._meta, hostName)
  if (callerUrl === baseUrl) return rootClient.callTool(stamped)
  const caller = new Client({ name: "agentproto-mcp-bridge", version: "0.1.0" })
  try {
    // The URL names a caller session, so no operator proof is sent: this call is that session's.
    await caller.connect(new StreamableHTTPClientTransport(new URL(callerUrl)))
    return await caller.callTool(stamped)
  } finally {
    await caller.close()
  }
}
