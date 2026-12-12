/**
 * Boot-time mount for the daemon-builtin MCP-Apps panels that live in
 * @agentproto/apps (sessions-panel, agents-overview, bureau-sessions,
 * session-story, live-session, session-chat, work-board).
 *
 * These panels used to be plain files in this package; they moved to
 * @agentproto/apps as house-app-quality code (see that package's README).
 * Each panel ships in two forms there: a real `defineApp()` `AppHandle`
 * (`agents: []`, UI-only — the catalog/emit/`app_install` path) and a
 * separate `make<Name>App(ops)` factory producing the `AgnoMcpApp` shape
 * this file mounts directly. This module wraps each factory with runtime's
 * own SessionDescriptor-typed `listSessions` ops and feeds the result
 * straight into `registerMcpApps` (mcp-apps-adapter.ts) alongside
 * `installedAppUiApps`, exactly where `builtinPanelApps` used to be built
 * inline in index.ts — no `app_install`/`AppRegistry` step, because the
 * factory needs LIVE daemon closures (`listSessions`, `httpBaseUrl`) that
 * the static `AppHandle`'s emitted `ui.html` snapshot can't carry. Public
 * tool ids, input schemas, resourceUris (`ui://<id>/view`, derived by
 * mcp-apps-adapter.ts), and `execute()` behavior are byte-identical to
 * before the move — only where the code lives changed.
 *
 * Kept separate from index.ts's terminal-panel-app wiring (which stays
 * local to runtime — it needs the PTY WebSocket + `spawnOrAttach`, not a
 * portable, dependency-free `AgnoMcpApp` factory) so this file is a
 * focused list of "here are the @agentproto/apps panels we mount
 * unconditionally, no install step required".
 *
 * Also home to `resolveBuiltinPanelUi` — the fallback `GET /apps/:appId/ui`
 * / `POST /apps/:appId/tool-call` (http-server.ts) take when `AppRegistry
 * .getApp` misses. A builtin panel is never persisted to `AppRegistry`
 * (there's no install step, per the doc above), so the standalone REST
 * bridge those routes serve to installed apps 404s for every builtin
 * unless something else resolves its html + `ui.tools` allowlist — this is
 * that something else.
 */

import {
  makeSessionsPanelApp,
  makeAgentsOverviewApp,
  makeBureauSessionsApp,
  makeSessionStoryPanelApp,
  makeLiveSessionApp,
  sessionsPanelApp,
  agentsOverviewApp,
  bureauSessionsApp,
  sessionStoryApp,
  liveSessionApp,
  sessionChatApp,
  makeSessionChatApp,
  SESSION_CHAT_APP_ID,
  workBoardApp,
  makeWorkBoardApp,
  reviewPanelApp,
  makeReviewPanelApp,
  storeApp,
  makeStoreApp,
  type AgnoMcpApp,
  type WorkBoardOutput,
  type ReviewPanelInput,
  type ReviewPanelOutput,
} from "@agentproto/apps"
import type { AppHandle } from "@agentproto/app"
import { stableAppEmbedToken } from "./embed-tokens.js"
import type { SessionDescriptor } from "./sessions/types.js"
import type { TaskRecord } from "./task-ledger.js"
import { STORE_UI_TOOLS } from "./store-panel-allowlist.js"

/** The store panel's catalog appId — http-server.ts's `GET /store` redirect
 *  target. The panel is self-served (never installed, never persisted to
 *  the daemon state), so no other identity is reachable. */
export const STORE_PANEL_APP_ID = storeApp.id ?? "@agentproto/store"

export interface BuiltinPanelAppsOps {
  listSessions(filter?: "running" | "all"): SessionDescriptor[]
  /** The daemon's own HTTP origin, e.g. "http://127.0.0.1:18790" — the
   *  live-session widget's SSE stream + bridge fallback connect here. */
  httpBaseUrl: string
  /** Whether the `@agentproto/session-chat` studio app is installed with a
   *  `ui` block. When false, `makeBuiltinPanelApps` mounts the
   *  `agentproto_session_chat` widget as a loopback-HTTP launcher that
   *  degrades to an install notice. When true, the native app's own MCP
   *  Apps tool (`app_ui_session_chat`, mounted separately from
   *  `AppRegistry` by `app-ui-apps.ts`) fully replaces it, so the launcher
   *  is omitted entirely — a strict-CSP host (Codex) can't fetch the
   *  loopback launcher's HTTP calls, and mounting both would just be a
   *  redundant, broken path. See `agent-tools.ts`'s matching
   *  `isSessionChatInstalled`-gated `agent_start` binding. */
  isSessionChatInstalled: () => boolean
  /** Full (unprojected) Task ledger records for a board — the work-board
   *  widget's read path. Omit `boardId` to resolve the operator's default
   *  board (`ws:<slug>`). */
  listTasks(boardId?: string): WorkBoardOutput<TaskRecord>
  /** The `agentproto_reviews` widget's initial-snapshot read path — bound to
   *  `reviewLedgerView(reviewRunner, ...)` (review-tools.ts), the exact
   *  function `review_ledger` itself calls, so the panel's execute() output
   *  and the tool's own reply can never drift apart into two
   *  implementations. Omitted (no review runner wired) ⇒ the panel isn't
   *  mounted at all — see `makeBuiltinPanelApps`. */
  listReviews?: (input: ReviewPanelInput) => Promise<ReviewPanelOutput>
  /** reads of the app store's read paths — `app_catalog`'s list, the
   *  installed-app list (`app_list`-shaped), and the `app_updates` check —
   *  so the store widget's execute() answer and the widget's OWN poll
   *  responses over the shared mechanism mean exactly the same names. The
   *  store panel's apply paths (app_install/app_resync/app_uninstall) do NOT
   *  close over these — the widget routes them through the SAME MCP verbs
   *  every other caller uses (see the panel's ui.tools below). */
  listCatalog?: () => Promise<ReadonlyArray<Record<string, unknown>>>
  listInstalled?: () => ReadonlyArray<Record<string, unknown>>
  listUpdates?: () => ReadonlyArray<Record<string, unknown>>
}

/**
 * Build the builtin panel apps, ready to pass into `registerMcpApps`
 * alongside installed apps' UI panels.
 */
export function makeBuiltinPanelApps(
  ops: BuiltinPanelAppsOps,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): AgnoMcpApp<any, any>[] {
  const sessionChatNativeInstalled = ops.isSessionChatInstalled()
  return [
    makeSessionsPanelApp<SessionDescriptor>({ listSessions: ops.listSessions }),
    makeAgentsOverviewApp<SessionDescriptor>({ listSessions: ops.listSessions }),
    makeBureauSessionsApp<SessionDescriptor>({ listSessions: ops.listSessions }),
    makeSessionStoryPanelApp<SessionDescriptor>({ listSessions: ops.listSessions }),
    // Live-session widget — resource ui://live_session/view, also bound to
    // `agent_start` via _meta.ui.resourceUri (agent-tools.ts) so a launch
    // auto-renders it.
    makeLiveSessionApp({ httpBaseUrl: ops.httpBaseUrl }),
    // Session-chat widget — thin loopback-HTTP launcher for the installed
    // `@agentproto/session-chat` app's standalone UI (deep-linked iframe when
    // installed, install notice otherwise; see apps/src/session-chat).
    // Mounted ONLY when the native app isn't installed: once it is, its own
    // MCP Apps tool (`app_ui_session_chat`, app-ui-apps.ts) is the one and
    // only launch path — a strict-CSP host (Codex) can't fetch this
    // widget's loopback HTTP calls, so offering both would just add a
    // broken option next to the working one. `agent_start`'s launch-card
    // binding (agent-tools.ts) makes the matching choice.
    ...(sessionChatNativeInstalled
      ? []
      : [
          makeSessionChatApp({
            httpBaseUrl: ops.httpBaseUrl,
            isSessionChatInstalled: ops.isSessionChatInstalled,
            // Hand every result a live embed token so a host-cached widget
            // (Claude Desktop's per-conversation srcdoc) re-arms itself
            // after a daemon restart instead of 403ing on its dead baked
            // token.
            mintEmbedToken: () => stableAppEmbedToken("agentproto_session_chat"),
          }),
        ]),
    // Work-board widget — kanban over the Task ledger (see apps/src/
    // work-board). Read path only; writes go through task_claim/
    // task_update/task_create over the bridge, same as every other caller.
    makeWorkBoardApp<TaskRecord>({ listTasks: ops.listTasks }),
    // Reviews widget — a verdict list + detail view over the review ledger
    // (see apps/src/review-panel). Writes go through review_cancel/
    // review_run/review_pr/review_export over the bridge, same as every
    // other caller. Mounted only when a review runner is wired (always true
    // on the real daemon; `listReviews` is optional here so a test harness
    // building `makeBuiltinPanelApps` without one — e.g.
    // `builtinPanelCatalogEntries`'s stub ops below — still gets a
    // deterministic, small app list).
    ...(ops.listReviews ? [makeReviewPanelApp({ listReviews: ops.listReviews })] : []),
    // App Store widget — the browser/launcher over app_catalog + installed
    // apps (see apps/src/store). Initial snapshot only when the ops are
    // wired; writes (install/update/uninstall) always go through the SAME
    // MCP verbs every other caller uses — no second install path.
    ...(ops.listCatalog && ops.listInstalled && ops.listUpdates
      ? [
          makeStoreApp({
            listCatalog: ops.listCatalog,
            listInstalled: ops.listInstalled,
            listUpdates: ops.listUpdates,
          }),
        ]
      : []),
  ]
}

/** The panels' `AppHandle`s (catalog identity: `id`/`name`/
 *  `description`), in the same order `makeBuiltinPanelApps` mounts their
 *  `AgnoMcpApp` counterparts — zipped together below to pair each handle
 *  with its actual mounted tool id / resource uri. */
const PANEL_APP_HANDLES: readonly AppHandle[] = [
  sessionsPanelApp,
  agentsOverviewApp,
  bureauSessionsApp,
  sessionStoryApp,
  liveSessionApp,
  sessionChatApp,
  workBoardApp,
  reviewPanelApp,
  storeApp,
]

export interface BuiltinPanelCatalogEntry {
  readonly appId: string
  readonly name: string
  readonly description: string
  readonly dir: string
  readonly category: "builtin"
  readonly installed: true
  readonly hasUi: true
  readonly hasArtifact: false
  readonly hasSkill: false
  /** The panel's actual, stable MCP tool id (distinct from `appId` above). */
  readonly toolId: string
  readonly resourceUri: string
}

/**
 * Catalog metadata for the builtin panels — for `app_catalog` / the
 * Apps tree, NOT for mounting them (see `makeBuiltinPanelApps` for that).
 * Always present, independent of `~/.agentproto/apps.json` or the catalog
 * file: these panels need no `app_install` step, so `app_catalog`'s caller
 * (app-tools.ts) merges this list in directly rather than reading it off
 * disk. `appId`/`name`/`description` come from each panel's real `AppHandle`
 * (`PANEL_APP_HANDLES`); `toolId`/`resourceUri` come from the actual mounted
 * `AgnoMcpApp` (`app.id`) since those are the real MCP-visible identifiers,
 * not the app handle's. `listSessions`/`httpBaseUrl`/`listTasks` below
 * are never invoked — only the static id metadata on each built `AgnoMcpApp`
 * is read.
 */
/** One builtin panel's standalone-serving material — the fallback
 *  `GET /apps/:appId/ui` / `POST /apps/:appId/tool-call` (http-server.ts)
 *  take when `AppRegistry.getApp` misses, since a builtin is never
 *  persisted there (see this file's header doc). `tools` is the panel's
 *  OWN declared allowlist — the same list `performBuiltinPanelToolCall`
 *  (app-tools.ts) gates dispatch against, so a builtin's tool-call route is
 *  exactly as locked down as an installed app's `ui.tools`. */
export interface BuiltinPanelUi {
  readonly html: string
  readonly tools: readonly string[]
}

/**
 * Guards the `sessionId` query param `GET /apps/:appId/ui` accepts for the
 * live-session builtin only (`resolveBuiltinPanelUi`'s `sessionId` param,
 * threaded through by `handleAppUiPage` in http-server.ts from the raw,
 * request-controlled query string). The review panel's reviewer-session
 * link (`apps/src/review-panel/ui/render.ts`'s `liveSessionUrl`) always
 * sends a real `mintSessionId()`-shaped id (sessions.ts: `sess_` + a hex
 * suffix), so this stays a narrow allowlist rather than the wider "id or
 * name" surface `live_session`'s own tool input accepts — a query param
 * that fails this check is silently ignored (the widget falls back to
 * self-discovering the newest running session) rather than trusted as-is
 * into the served page's `window.__APP_INIT__`.
 */
const DEEP_LINK_SESSION_ID_RE = /^sess_[A-Za-z0-9_-]+$/

export function isValidDeepLinkSessionId(id: string): boolean {
  return DEEP_LINK_SESSION_ID_RE.test(id)
}

/**
 * Resolve a builtin panel's standalone html + tool allowlist by its catalog
 * `appId` (e.g. `@agentproto/work-board`) — `undefined` for anything that
 * isn't one of the panels this WP covers, which the caller must then 404
 * rather than fall through to an installed-app lookup.
 *
 * `@agentproto/session-chat-widget` (`sessionChatApp`) is deliberately NOT
 * resolvable here even though it's in `PANEL_APP_HANDLES`: its html is only
 * ever a deep-link iframe (or install notice) pointed at the INSTALLED
 * `@agentproto/session-chat` app's own `/apps/:appId/ui` (see
 * session-chat/index.ts's `sessionChatAppUrl`) — that route already serves
 * it, so there is no separate standalone content to serve under the
 * widget's own id.
 *
 * `live-session` is the one panel whose html is origin-dependent
 * (`window.__APP_INIT__.httpBaseUrl`, read by its SSE `EventSource`) — its
 * static `AppHandle.ui.html` (the catalog/emit/`app_install` snapshot) bakes
 * the daemon's documented DEFAULT port, which is only correct when the
 * daemon happens to be running there. Re-rendered here with the CALLER's
 * own `httpBaseUrl` (the requesting daemon's real origin, derived by
 * http-server.ts from the request itself) instead, so the served widget's
 * stream always points at the daemon that's actually serving it. It's also
 * the one panel whose html is now `sessionId`-dependent: a validated
 * `sessionId` (`isValidDeepLinkSessionId` above) is baked into the SAME
 * `window.__APP_INIT__` the widget's own boot() already reads (live-
 * session/panel.ts), pinning its focus to that session instead of self-
 * discovering the newest running one — this is what the review panel's
 * reviewer-session link deep-links to. An invalid/absent `sessionId` is
 * indistinguishable from omitting it. Every other panel's html only ever
 * talks to its host via the relative `./tool-call` bridge fetch, so it's
 * served unmodified and ignores this param entirely.
 */
export function resolveBuiltinPanelUi(
  appId: string,
  httpBaseUrl: string,
  sessionId?: string,
): BuiltinPanelUi | undefined {
  if (appId === liveSessionApp.id) {
    const pinnedSessionId = sessionId && isValidDeepLinkSessionId(sessionId) ? sessionId : undefined
    const app = makeLiveSessionApp({ httpBaseUrl })
    const html =
      typeof app.html === "function" ? app.html({ httpBaseUrl, sessionId: pinnedSessionId }) : app.html
    return { html, tools: liveSessionApp.ui?.tools ?? [] }
  }
  if (appId === storeApp.id) {
    return { html: storeApp.ui?.html ?? "", tools: STORE_UI_TOOLS }
  }
  const handle = [sessionsPanelApp, agentsOverviewApp, bureauSessionsApp, sessionStoryApp, workBoardApp, reviewPanelApp].find(
    h => h.id === appId,
  )
  if (!handle?.ui) return undefined
  return { html: handle.ui.html, tools: handle.ui.tools ?? [] }
}

export function builtinPanelCatalogEntries(): BuiltinPanelCatalogEntry[] {
  const apps = makeBuiltinPanelApps({
    listSessions: () => [],
    httpBaseUrl: "http://127.0.0.1:0",
    isSessionChatInstalled: () => false,
    listTasks: (boardId) => ({ boardId: boardId ?? "ws:default", tasks: [] }),
    // Always provided (never omitted) here, same reasoning as
    // `isSessionChatInstalled: () => false` above: `PANEL_APP_HANDLES` is
    // zipped against this call's output BY INDEX, so the review panel and
    // the store must always be present in this specific call regardless of
    // whether the real daemon happens to have a review runner wired or any
    // store ops at all.
    listReviews: async () => ({ total: 0, attestations: [] }),
    listCatalog: async () => [],
    listInstalled: () => [],
    listUpdates: () => [],
  })
  return apps.map((app, i) => {
    const handle = PANEL_APP_HANDLES[i]!
    const slug = (handle.id ?? app.id).replace(/^@[^/]+\//, "")
    return {
      appId: handle.id ?? `@agentproto/${slug}`,
      name: handle.name ?? app.title,
      description: handle.description ?? app.description ?? app.title,
      dir: `packages/apps/src/${slug}`,
      category: "builtin",
      installed: true,
      hasUi: true,
      hasArtifact: false,
      hasSkill: false,
      toolId: app.id,
      resourceUri: `ui://${app.id}/view`,
    }
  })
}
