/** The routes of the owner opening (the entry page, the proof for a code, the code for a key, a key for a session link, a key for a code to another page of the same app), in one place for the server, the tunnel gate and the proof gate's open list. */

/** The GET page (`/apps/<id>/open/telegram` with an optional page below it; the id stops at the first `/open/telegram`), the shared window
 * brick served below it, and the POSTs (the proof for a code, the code for a key, a key for the link of one session, a key for a handover
 * code, a key for its capability list). */
const OWNER_OPEN_ROUTES = {
  page: /^\/apps\/(.+?)\/open\/telegram(?:\/(.+?))?\/?$/,
  post: /^\/apps\/(.+?)\/open\/telegram\/(exchange|key|session-link|handover|capabilities)$/,
} as const
export const OWNER_OPEN_PAGE_RE = OWNER_OPEN_ROUTES.page
export const OWNER_OPEN_POST_RE = OWNER_OPEN_ROUTES.post

/** The tool-call route, the only one that reads a session key. */
export const OWNER_TOOL_CALL_RE = /^\/apps\/(.+)\/tool-call$/

/**
 * The shared chat-window brick (`apps/owner-opening/window-brick.ts`), served under the entry page's own address so a page the daemon does
 * not rewrite — one opened by a link — may include it with `<script src>`: `/apps/<appId>/open/telegram/window.js`.
 */
export const OWNER_WINDOW_SCRIPT_NAME = "window.js"

/** An app id as the host writes it: plain characters only, so it can sit in a page, a log line or a path as it is. */
export const OWNER_APP_ID_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

export type OwnerOpenRoute =
  | { kind: "page"; appId: string; rest: string | undefined }
  | { kind: "window"; appId: string }
  | { kind: "exchange" | "key" | "session-link" | "handover" | "capabilities"; appId: string }

/** Which of the routes this is, with a plain app id, or undefined. The one reading the server, the tunnel gate and the proof gate share. */
export function matchOwnerOpenRoute(method: string, path: string): OwnerOpenRoute | undefined {
  const decode = (raw: string): string | undefined => {
    try {
      return decodeURIComponent(raw)
    } catch {
      return undefined
    }
  }
  if (method === "POST") {
    const m = OWNER_OPEN_POST_RE.exec(path)
    const appId = m?.[1] === undefined ? undefined : decode(m[1])
    return m && appId !== undefined && OWNER_APP_ID_RE.test(appId) ? { kind: m[2] as "exchange" | "key" | "session-link" | "handover" | "capabilities", appId } : undefined
  }
  if (method === "GET" || method === "HEAD") {
    const m = OWNER_OPEN_PAGE_RE.exec(path)
    const appId = m?.[1] === undefined ? undefined : decode(m[1])
    if (!m || appId === undefined || !OWNER_APP_ID_RE.test(appId)) return undefined
    // The brick's own file, at the one name that is not a page below the entry page.
    return m[2] === OWNER_WINDOW_SCRIPT_NAME ? { kind: "window", appId } : { kind: "page", appId, rest: m[2] }
  }
  return undefined
}
