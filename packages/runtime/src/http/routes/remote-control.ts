import { type IncomingMessage, type ServerResponse } from "node:http"
import type { RemoteController, EnableInput } from "../../remote-controller.js"
import { readJsonBody } from "../../http-request-body.js"

/**
 * REST twin of the MCP `remote_enable` / `remote_disable` / `remote_status`
 * tools (remote-tools.ts) — same `RemoteController` singleton, so the two
 * surfaces can never disagree about whether a tunnel is up. Exists for
 * `agentproto remote enable/disable/status`: unlike an MCP tool call, a CLI
 * subcommand talking to an already-running daemon goes over REST, the same
 * way `agentproto tunnel` / `agentproto sessions` do (see
 * `_daemon-helpers.ts`'s `discoverDaemon`).
 *
 * No gate beyond what already applies to every route (the P0 tunnel-bearer
 * gate for non-loopback traffic, `tunnelBearerAllowed`) — same trust model
 * as `/tunnels`, which has none either: a loopback CLI caller is trusted,
 * exactly as it is for `agent_start`/`file_write`/every other MCP tool.
 */
export async function handleRemoteControl(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  controller: RemoteController,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/remote/status" && req.method === "GET") {
    json(200, controller.status())
    return true
  }

  if (path === "/remote/enable" && req.method === "POST") {
    const body = await readJsonBody(req)
    const b: Record<string, unknown> =
      typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {}
    const input: EnableInput = {
      ...(b.provider === "quick" ? { provider: "quick" as const } : {}),
      ...(typeof b.targetPort === "number" ? { targetPort: b.targetPort } : {}),
      ...(typeof b.targetHost === "string" ? { targetHost: b.targetHost } : {}),
      ...(typeof b.phoneLink === "boolean" ? { phoneLink: b.phoneLink } : {}),
    }
    try {
      const result = await controller.enable(input)
      json(200, result)
    } catch (err) {
      json(409, {
        error: "remote_enable_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  if (path === "/remote/disable" && req.method === "POST") {
    const result = await controller.disable()
    json(200, result)
    return true
  }

  return false
}
