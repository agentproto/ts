/**
 * HTML bundle for the approvals panel: what waits for a person (requests, held harness prompts, questions) and the requests already decided,
 * read-only. It decides nothing and holds no link that does.
 *
 * The panel is served on an origin of its own (`OWN_ORIGIN_PANEL_APPS` in the daemon) and reads `GET /approvals/inbox` there, and the two rules reads
 * that need a grant (`OWN_ORIGIN_PANEL_READS`): the only reads the daemon lets its host make. It calls no tool, so it is not an MCP app and has no `app_ui_*` tool.
 *
 * `APPROVALS_PANEL_HTML` is a single-file Vite build (./ui/**, bundled by ./ui/vite.config.ts) that lands in ./panel.generated.ts, a gitignored
 * artifact rebuilt by `generate:ui` (scripts/build-approvals-ui.mjs), like the work-board and review panels.
 */

import { APPROVALS_PANEL_HTML_GENERATED } from "./panel.generated.js"

export const APPROVALS_PANEL_APP_ID = "@agentproto/approvals"

/** No tool: the panel reads one route of the daemon with `fetch`. */
export const APPROVALS_PANEL_UI_TOOLS = [] as const

export const APPROVALS_PANEL_HTML = APPROVALS_PANEL_HTML_GENERATED
