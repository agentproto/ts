/**
 * McpApp definition for the session-chat builtin widget — a thin launcher
 * for the installed `@agentproto/session-chat` app's UI, exposed as a BUILTIN
 * daemon panel so MCP-Apps clients (and the VS Code appPanel surface) can
 * open the chat from `app_catalog` without installing anything into the
 * MCP surface itself.
 *
 * Uses the AgnoMcpApp contract (a local McpApp-compatible shape that does
 * NOT depend on @agstudio/mcp-apps or Mastra), same as sessions-panel /
 * live-session — the host (@agentproto/runtime) wires this factory's output
 * via `registerMcpApps` from its mcp-apps-adapter.ts at boot time, with the
 * mounted list assembled in runtime's builtin-apps.ts.
 *
 * Serving approach (decided; see the PR description for the tradeoffs):
 *   (a) App installed → the tool returns the app's standalone deep-link
 *       (`GET /apps/@agentproto/session-chat/ui?session=<id>&embed=1`) and the
 *       panel HTML is a thin full-viewport iframe of it. No duplicate chat
 *       bundle: the UI is the studio-built app, served by the daemon's
 *       standalone app host. The daemon relaxes that route's
 *       `frame-ancestors 'none'` only when `?embed=1` is present.
 *   (b) App NOT installed → the panel HTML is a small readable notice
 *       pointing at `agentproto app install`. Never a vendored/reimplemented
 *       chat UI.
 *
 * This module also exports `sessionChatApp`, a real `defineApp()`
 * `AppHandle` (`agents: []`, UI-only) — the catalog/emit/`app_install`
 * path. Its `ui.html` is the fallback notice, since `AppUiDefinition.ui.html`
 * is a plain static string and can't know at emit time whether the sibling
 * app is installed; the live-mounted `makeSessionChatApp` below is the one
 * that resolves installed-ness per boot.
 */

import { z } from "zod"
import { defineApp, type AppHandle } from "@agentproto/app"
import type { AgnoMcpApp } from "../mcp-app-types.js"
import { SESSION_CHAT_FALLBACK_HTML, sessionChatEmbedHtml } from "./panel.js"

export { SESSION_CHAT_FALLBACK_HTML, sessionChatEmbedHtml }
export { BLOB_BOOT_MESSAGE_TYPE, blobEmbedScript } from "./blob-embed.js"

/** The installed studio app this builtin widget is a launcher for. */
/** Canonical id. The old `@agentik/session-chat` stays accepted through
 *  `RENAMED_APPS` (renamed-apps.ts). */
export const SESSION_CHAT_APP_ID = "@agentproto/session-chat"

export const sessionChatInputSchema = z.object({
  sessionId: z
    .string()
    .optional()
    .describe(
      "Deep-link the chat to an existing session by id (e.g. `sess_xxx`). " +
        "Omit to open the app with its session picker.",
    ),
})

export type SessionChatInput = z.infer<typeof sessionChatInputSchema>

export interface SessionChatOutput {
  /** Whether the `@agentproto/session-chat` app is installed (with a UI) on
   *  the daemon this widget is mounted on. */
  installed: boolean
  /** The app's standalone deep-link url when installed, else null. */
  url: string | null
  /** A live per-boot embed token, when the host daemon supplies one (see
   *  `SessionChatOps.mintEmbedToken`). The panel adopts it over the token
   *  baked into its resource HTML, which dies with the daemon boot that
   *  rendered it — hosts that cache the widget per conversation (Claude
   *  Desktop) otherwise replay a dead token and 403 forever after a daemon
   *  restart. Absent when the deep link is unavailable anyway. */
  embedToken?: string
  /** When NOT installed: the daemon's App Store deep link with the entry
   *  pre-selected (absolute, so it works from an MCP host iframe whose own
   *  origin is not the daemon's). */
  storeUrl?: string
}

export interface SessionChatOps {
  /** The daemon's own HTTP origin, e.g. "http://127.0.0.1:18790" — the
   *  standalone app host the chat UI is served from. */
  httpBaseUrl: string
  /** Whether the `@agentproto/session-chat` app is installed with a `ui`
   *  block. The runtime supplies this from its AppRegistry; optional so
   *  tests/consumers without a registry can omit it (treated as false). */
  isSessionChatInstalled?: () => boolean
  /** A live per-boot embed token for the panel to adopt (runtime
   *  embed-tokens.ts `stableAppEmbedToken`). Optional: consumers without a
   *  token registry (tests, docs) omit it and the panel keeps whatever was
   *  baked into its HTML. */
  mintEmbedToken?: () => string
}

/**
 * Deep-link into the installed app's standalone UI — the same url shape the
 * VS Code chat-panel webview iframes (`chatPanelUrl` in
 * packages/vscode/src/commands/sessionView.logic.ts).
 */
export function sessionChatAppUrl(httpBaseUrl: string, sessionId?: string): string {
  const base = `${httpBaseUrl.replace(/\/+$/, "")}/apps/${SESSION_CHAT_APP_ID}/ui`
  const params = new URLSearchParams()
  if (sessionId) params.set("session", sessionId)
  params.set("embed", "1")
  return `${base}?${params.toString()}`
}

/** The daemon's App Store (`GET /store`, store plan S6) with this app
 *  pre-selected for install. */
export function sessionChatStoreUrl(httpBaseUrl: string): string {
  return `${httpBaseUrl.replace(/\/+$/, "")}/store?install=${encodeURIComponent(SESSION_CHAT_APP_ID)}`
}

/** The daemon origin the widget's host-iframe CSP must allow both as a
 *  frame target (the direct-src mount) AND as a connect target (the blob
 *  pass-through fetches the chat html, and the blob document's own daemon
 *  calls inherit the widget CSP — see ./blob-embed.ts). Same derivation as
 *  live-session's connectDomains entry. */
function daemonOrigin(httpBaseUrl: string): string {
  return new URL(httpBaseUrl).origin
}

/**
 * Factory: close over the daemon origin + the installed-ness check so
 * execute() needs nothing beyond the tool input (no registry access inside
 * the app itself — mirrors live-session/index.ts).
 */
export function makeSessionChatApp(
  ops: SessionChatOps,
): AgnoMcpApp<SessionChatInput, SessionChatOutput> {
  const installed = ops.isSessionChatInstalled?.() ?? false
  return {
    id: "agentproto_session_chat",
    title: "Session Chat",
    description:
      "Open the Session Chat app — a chat-thread view of any agentproto " +
      "daemon session: full transcript replay, live follow-over SSE, and a " +
      "composer that sends prompts into the same session. Requires the " +
      "`@agentproto/session-chat` app to be installed; without it the panel " +
      "shows install instructions. Pass `sessionId` to deep-link straight " +
      "into a known session.",
    inputSchema: sessionChatInputSchema,
    execute: async input => {
      if (!installed) return { installed, url: null, storeUrl: sessionChatStoreUrl(ops.httpBaseUrl) }
      const token = ops.mintEmbedToken?.()
      return {
        installed,
        url: sessionChatAppUrl(ops.httpBaseUrl, input.sessionId),
        // Re-arms a cached widget whose baked token died with an earlier
        // daemon boot (see SessionChatOutput.embedToken).
        ...(token ? { embedToken: token } : {}),
      }
    },
    html: (initData: SessionChatOutput) => sessionChatEmbedHtml(initData),
    // Spec-correct either way (ext-apps McpUiResourceMeta). Measured
    // 2026-09-18: Claude Desktop / Codex do NOT merge frameDomains into
    // their widget frame-src; whether they merge connectDomains is unknown,
    // so the panel probes it at runtime (blob fetch → fallback) rather than
    // assuming either way.
    csp: {
      frameDomains: [daemonOrigin(ops.httpBaseUrl)],
      connectDomains: [daemonOrigin(ops.httpBaseUrl)],
    },
  }
}

export const sessionChatApp: AppHandle = defineApp({
  id: "@agentproto/session-chat-widget",
  name: "Session Chat",
  description:
    "Open the Session Chat app — a chat-thread view of any agentproto daemon session, deep-linked " +
    "by sessionId. A thin builtin launcher for the installed @agentproto/session-chat app.",
  agents: [],
  ui: {
    html: SESSION_CHAT_FALLBACK_HTML,
    title: "Session Chat",
    // `session_restart` is what makes an ENDED session (completed / killed /
    // exited / crashed) recoverable from the chat instead of a dead end: the
    // UI offers "Restart session" in place of the composer, and the tool
    // resumes the same conversation (ACP-level resume via the adapter session
    // id, fresh spawn as fallback) and returns a NEW session id the chat
    // navigates to. Kept in step with the installed app's own allowlist
    // (`@agentproto/session-chat`'s APP.md `ui.tools`) — a tool missing from
    // EITHER list is refused for the surface that reads it.
    tools: [
      "session_list",
      "agent_start",
      "adapter_list",
      "conversation_read",
      "session_restart",
      // SANDBOX-VISIBILITY-JOIN: lets a "Devices" view group sessions by
      // paired host (e.g. a CI reviewer box) instead of only this daemon's
      // own. Read-only. NOTE: the installed `@agentproto/session-chat` app's
      // own APP.md `ui.tools` allowlist needs the SAME two names added in
      // lockstep (see the comment above) — that app's source lives outside
      // this repo, so its UI won't actually call these until that's done too.
      "device_list",
      "device_sessions",
      // Session artifacts (documents, images, ...): the chat's artifact
      // panel lists and pins them, add/get create and open one. Same
      // lockstep rule: the installed app's APP.md `ui.tools` must carry
      // the ones its UI calls (today `session_artifact_list` and
      // `session_artifact_pin`).
      "session_artifact_add",
      "session_artifact_list",
      "session_artifact_get",
      "session_artifact_pin",
    ],
  },
})
