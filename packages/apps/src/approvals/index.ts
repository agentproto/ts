/**
 * The approvals panel as a catalog handle (`ui` only, no agent, no tool). The daemon serves it from `resolveBuiltinPanelUi` on an origin of its
 * own; it is not mounted as an MCP app.
 */
import { defineApp, type AppHandle } from "@agentproto/app"
import { APPROVALS_PANEL_APP_ID, APPROVALS_PANEL_HTML, APPROVALS_PANEL_UI_TOOLS } from "./panel.js"

export { APPROVALS_PANEL_APP_ID, APPROVALS_PANEL_HTML, APPROVALS_PANEL_UI_TOOLS }

export const approvalsPanelApp: AppHandle = defineApp({
  id: APPROVALS_PANEL_APP_ID,
  name: "Approvals",
  description: "What waits for an answer (requests, held prompts, questions) and the requests already decided, read-only: it says why each one is there, since when, and where to answer.",
  agents: [],
  ui: {
    html: APPROVALS_PANEL_HTML,
    title: "Approvals",
    tools: [...APPROVALS_PANEL_UI_TOOLS],
  },
})
