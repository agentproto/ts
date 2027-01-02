/**
 * The one answer to `GET /apps/<appId>/open/telegram/window.js` (the shared chat-window brick, `apps/owner-opening/window-brick.ts`).
 *
 * A constant, on purpose: it is built from no request. The route adds only the rate limit, so no credential, no query, no fragment and no app
 * id of the caller reaches these bytes — the same file answers every app and every caller, and including it grants nothing.
 */
import { WINDOW_SCRIPT_SOURCE } from "../../apps/owner-opening/window-brick.js"

export interface WindowScriptAnswer {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export const WINDOW_SCRIPT_ANSWER: WindowScriptAnswer = {
  status: 200,
  headers: {
    "content-type": "text/javascript; charset=utf-8",
    // The same bytes for every app: a page may keep them for a while, and nothing in them changes per app or per caller.
    "cache-control": "public, max-age=300",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  },
  body: WINDOW_SCRIPT_SOURCE,
}
