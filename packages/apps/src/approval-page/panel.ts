/**
 * HTML bundle for the approval PAGE app: the one request a card's button names, and its two answers.
 *
 * It serves a page and nothing else — no agent, no tool, no app data. The page is public by nature (it is opened from a chat);
 * everything it shows comes back from one exchange of the opener's signed proof, and it can neither list requests nor read one
 * on its own. That is why its id is reserved (`RESERVED_APP_PAGE_IDS` in the daemon) and why the daemon names it as the page app
 * only while `approvals.pageDecides` is on.
 *
 * `APPROVAL_PAGE_HTML` is a single-file Vite build (./ui/**, bundled by ./ui/vite.config.ts) that lands in
 * ./panel.generated.ts, a gitignored artifact rebuilt by `generate:ui` (scripts/build-approval-page-ui.mjs), like the
 * work-board, review and approvals panels.
 */

import { APPROVAL_PAGE_HTML_GENERATED } from "./panel.generated.js"

export const APPROVAL_PAGE_APP_ID = "@agentproto/approval-page"

/** No tool: the page trades a proof for a session and answers one request. */
export const APPROVAL_PAGE_UI_TOOLS = [] as const

export const APPROVAL_PAGE_HTML = APPROVAL_PAGE_HTML_GENERATED
