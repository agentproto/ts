import type { ServerResponse } from "node:http"
import { deleteUserPreset } from "../../user-presets.js"

/**
 * `DELETE /user-presets/:id` — remove a favorite. The caller has already
 * passed the token gate and decoded the id.
 *
 *   200 { deleted: true }   removed
 *   404 { deleted: false }  no such preset
 *   500 { error: "delete_failed", message }  the store refused (for example
 *       an unreadable presets file, or another preset extends this one)
 */
export async function handleUserPresetDelete(res: ServerResponse, id: string): Promise<void> {
  try {
    const deleted = await deleteUserPreset(id)
    res.writeHead(deleted ? 200 : 404, { "content-type": "application/json" })
    res.end(JSON.stringify({ deleted }))
  } catch (err) {
    res.writeHead(500, { "content-type": "application/json" })
    res.end(
      JSON.stringify({
        error: "delete_failed",
        message: err instanceof Error ? err.message : String(err),
      }),
    )
  }
}
