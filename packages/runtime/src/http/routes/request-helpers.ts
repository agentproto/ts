/**
 * Small request helpers moved out of `http-server.ts` to keep that file under
 * its freeze cap.
 */

/**
 * Map a `POST /sessions/:id/kill` body's optional `reason` field (the HTTP
 * twin of `agent_kill`'s `reason` MCP arg) onto the `SessionEndReason` the
 * kill should carry. `"completed"` / `"stopped"` map onto
 * `operator-completed` / `operator-stopped`; anything else (missing body,
 * wrong type, unrecognized string) falls back to `operator-stopped` — the
 * kill is still tagged as a deliberate operator action, just without a
 * stated outcome.
 */
export function parseOperatorKillReason(body: unknown): "operator-completed" | "operator-stopped" {
  const raw =
    body && typeof body === "object" ? (body as Record<string, unknown>).reason : undefined
  return raw === "completed" ? "operator-completed" : "operator-stopped"
}
