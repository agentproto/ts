/**
 * Mock tool handlers for standalone mode — the connection falls back to
 * these when there's no host `window.McpApp` and no `app dev` bridge to
 * reach (plain `vite dev`, or opening the built output via `file://`), so
 * the UI still renders with representative data instead of erroring.
 */

import type { StandaloneToolHandler } from "@agentproto/sdk/client"

let previewRun = 0

export const standaloneTools: Readonly<Record<string, StandaloneToolHandler>> = {
  app_run: async () => {
    await new Promise((resolve) => setTimeout(resolve, 600))
    const id = `preview-${++previewRun}`
    return {
      appRunId: id,
      sessions: [{ sessionId: id }],
    }
  },
  session_recap: () => ({
    lastOutputText: "This is a preview reply. Open the app through agentproto to ask your signed-in agent.",
  }),
  app_status: () => ({
    sessions: [{ activity: { state: "succeeded" } }],
  }),
}
