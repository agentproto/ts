import { type IncomingMessage, type ServerResponse } from "node:http"
import { listPresets } from "../../preset-tools.js"

/**
 * /presets route — list built-in provider gateway presets with live key-env
 * status. Static data (no registry), so this route is registered
 * unconditionally — no opt-in flag like /tunnels's TunnelRegistry.
 *
 *   GET /presets → { presets: AdapterEntry<PresetInfo>[] }
 *
 * Status reflects THIS process's environment (the daemon's — i.e. where agents
 * spawn), not the CLI caller's: "ready" when the provider's key env var is set,
 * "available" otherwise.
 */
export async function handlePresets(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/presets" && req.method === "GET") {
    json(200, { presets: listPresets() })
    return true
  }
  return false
}
