import { type IncomingMessage, type ServerResponse } from "node:http"
import type { LlmEndpointRegistry } from "../../llm-endpoint-registry.js"

/**
 * /llm-endpoint routes — status + restart for the daemon-managed
 * `@agentproto/inference-endpoint` proxy sidecar. REST twin of the MCP
 * `llm_endpoint_status` / `llm_endpoint_start` / `llm_endpoint_stop` tools
 * (llm-endpoint-tools.ts), same `LlmEndpointRegistry` singleton — for
 * `agentproto llm gateway status|restart` and the "LLM gateway" doctor step,
 * both of which run as a separate CLI invocation from the live daemon and so
 * cannot reach the in-process registry directly.
 *
 *   GET  /llm-endpoint/status  → LlmEndpointStatusReport
 *   POST /llm-endpoint/restart → LlmEndpointDescriptor (stop, then start)
 */
export async function handleLlmEndpoint(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  registry: LlmEndpointRegistry,
): Promise<boolean> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }

  if (path === "/llm-endpoint/status" && req.method === "GET") {
    json(200, await registry.status())
    return true
  }

  if (path === "/llm-endpoint/restart" && req.method === "POST") {
    // Preserve the CURRENTLY-configured port across the restart — `start()`
    // with no `port` falls back to the built-in default (18090), which
    // would silently relocate a sidecar an operator deliberately runs on a
    // different port (`LLM_ENDPOINT_PORT` at boot, or an explicit
    // `llm_endpoint_start` port) onto the wrong one. `owner:"external"`
    // never went through OUR `start()`, so there's no port of ours to keep —
    // `stop()` is a no-op for it (never spawned by us) and `start()` falls
    // through to the default, same as any first-ever start.
    const priorPort = registry.get()?.port
    try {
      await registry.stop()
      const desc = await registry.start(priorPort ? { port: priorPort } : {})
      json(200, desc)
    } catch (err) {
      json(500, {
        error: "restart_failed",
        message: err instanceof Error ? err.message : String(err),
      })
    }
    return true
  }

  return false
}
