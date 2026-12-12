/**
 * Routing rule for how a session opens — pure, no vscode import, so
 * `agentproto.openSession` and `agentproto.openSessionInChat` (extension.ts)
 * share one decision.
 *
 * `agentproto.sessionView` picks between the Session Chat app UI
 * (`@agentproto/session-chat`, served by the daemon's standalone app host and
 * opened in a browser tab — the chat UI talks REST/SSE directly to the daemon,
 * not through the mcp-apps bridge) and the builtin transcript webview panel.
 * Chat wins only when the app is actually installed with a `ui` block;
 * otherwise we fall back silently to the builtin panel.
 */

import { appStandaloneUrl } from "../webview/appPanel.logic.js"
import { appIdAliases } from "@agentproto/apps/renamed-apps"
import type { InstalledAppInfo } from "../client/types.js"

/** Canonical id; a daemon that still has the app under its old id is matched
 *  through the `RENAMED_APPS` table. */
export const SESSION_CHAT_APP_ID = "@agentproto/session-chat"

export type SessionViewSetting = "chat" | "builtin" | "chat-panel"

export type SessionOpenRoute =
  | { kind: "chat"; url: string }
  | { kind: "chat-panel"; url: string }
  | { kind: "builtin" }

/** Deep-link into the session-chat UI with the picker pre-resolved. The
 *  session rides in the fragment (`#session=`), the app's live selection:
 *  the document URL stays the same for every session, so the shell's
 *  HTTP cache entry (etag revalidation) is shared across them. */
export function chatUrl(daemonUrl: string, sessionId: string, appId: string = SESSION_CHAT_APP_ID): string {
  return `${appStandaloneUrl(daemonUrl, appId)}${sessionFragment(sessionId)}`
}

function sessionFragment(sessionId: string): string {
  return `#session=${encodeURIComponent(sessionId)}`
}

/** VS Code glob (`workbench.action.browser.open`'s `reuseUrlFilter`) matching
 *  any open session-chat tab on this daemon, whichever session it shows.
 *  `/ui/**` rather than `/ui`: the app's router rewrites the address bar to
 *  `/ui/`, and the glob also matches the bare `/ui`. */
export function chatReuseUrlFilter(daemonUrl: string, appId: string = SESSION_CHAT_APP_ID): string {
  return `${appStandaloneUrl(daemonUrl, appId)}/**`
}

/** The chat url for embedding in an iframe (the `embed=1` param asks the app
 *  to strip its sidebar; it degrades gracefully when the app ignores it). */
export function chatPanelUrl(daemonUrl: string, sessionId: string, appId: string = SESSION_CHAT_APP_ID): string {
  return `${appStandaloneUrl(daemonUrl, appId)}?embed=1${sessionFragment(sessionId)}`
}

/** Whether an installed app record is the Session Chat app with a UI. */
export function installedSessionChatApp(apps: InstalledAppInfo[]): boolean {
  return installedSessionChatAppId(apps) !== undefined
}

/** The id the Session Chat app is installed under (new id, or the old one on
 *  a daemon that has not migrated), when it is installed with a `ui`. Links
 *  built with it work against a daemon with or without the alias. */
export function installedSessionChatAppId(apps: InstalledAppInfo[]): string | undefined {
  const ids = appIdAliases(SESSION_CHAT_APP_ID)
  // Canonical id first: with both installed, the new one wins.
  return ids.find(id => apps.some(app => app.appId === id && !!app.ui))
}

/**
 * Resolve how a session opens:
 * - `chat` when the setting is `chat` AND the app is installed with a `ui`
 *   block — url is the standalone app host deep-linked to the session.
 * - `chat-panel` when the setting is `chat-panel` AND the app is installed —
 *   url is the same deep link with `&embed=1`, for an iframe webview panel.
 * - otherwise `builtin` (setting is `builtin`, or the app is missing —
 *   silent fallback, no nagging).
 */
export function resolveSessionOpen(
  apps: InstalledAppInfo[],
  sessionView: SessionViewSetting,
  daemonUrl: string,
  sessionId: string,
): SessionOpenRoute {
  const appId = installedSessionChatAppId(apps)
  if (appId !== undefined) {
    if (sessionView === "chat") {
      return { kind: "chat", url: chatUrl(daemonUrl, sessionId, appId) }
    }
    if (sessionView === "chat-panel") {
      return { kind: "chat-panel", url: chatPanelUrl(daemonUrl, sessionId, appId) }
    }
  }
  return { kind: "builtin" }
}