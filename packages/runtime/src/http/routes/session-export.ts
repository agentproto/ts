import type { IncomingMessage, ServerResponse } from "node:http"
import type { SessionsRegistry } from "../../sessions/registry-interface.js"
import { exportAgentSession } from "../../transcripts/transcript-export.js"

/** Transcript export defaults to a JSON envelope. `raw=1` returns the Markdown body. */
export async function handleSessionExport(
  req: IncomingMessage,
  res: ServerResponse,
  registry: SessionsRegistry,
  rawIdOrName: string,
  id: string,
  deviceMirrorSync?: (id: string) => Promise<unknown>,
): Promise<void> {
  const json = (status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" })
    res.end(JSON.stringify(body))
  }
  const qs = new URL(req.url ?? "/", "http://localhost").searchParams
  const format = qs.get("format") ?? "markdown"
  if (format !== "markdown" && format !== "json") {
    json(400, { error: "invalid_format", message: "format must be markdown or json" })
    return
  }

  if (deviceMirrorSync) {
    try {
      await deviceMirrorSync(id)
    } catch {
      // A device mirror sync failure must not block reading local turns.
    }
  }

  const raw = qs.get("raw") === "1"
  // `harness` is canonical, `adapter` its deprecated alias.
  const adapter = qs.get("harness") || qs.get("adapter")
  const cwd = qs.get("cwd")
  const source = qs.get("source")
  const result = await exportAgentSession({
    sessionId: rawIdOrName,
    registry,
    format: raw ? "markdown" : format,
    ...(adapter ? { adapter } : {}),
    ...(cwd ? { cwd } : {}),
    ...(source === "native" || source === "daemon" ? { source } : {}),
  })
  if (result.content.startsWith("Error:")) {
    json(result.content.includes("not found") ? 404 : 422, {
      error: "export_failed",
      message: result.content,
      sessionId: rawIdOrName,
      adapter: result.adapter,
    })
  } else if (raw) {
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "x-content-type-options": "nosniff" })
    res.end(result.content)
  } else {
    json(200, result)
  }
}
