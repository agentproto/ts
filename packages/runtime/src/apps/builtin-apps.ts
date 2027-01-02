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
 * straight into `registerMcpApps` (mcp/apps-adapter.ts) alongside
 * `installedAppUiApps`, exactly where `builtinPanelApps` used to be built
 * inline in index.ts — no `app_install`/`AppRegistry` step, because the
 * factory needs LIVE daemon closures (`listSessions`, `httpBaseUrl`) that
 * the static `AppHandle`'s emitted `ui.html` snapshot can't carry. Public
 * tool ids, input schemas, resourceUris (`ui://<id>/view`, derived by
 * mcp/apps-adapter.ts), and `execute()` behavior are byte-identical to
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
  resolveInstalledAppId,
  workBoardApp,
  approvalsPanelApp,
  APPROVALS_PANEL_APP_ID,
  approvalPageApp,
  APPROVAL_PAGE_APP_ID,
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
import { stableAppEmbedToken } from "../embed-tokens.js"
import type { SessionDescriptor } from "../sessions/types.js"
import type { TaskRecord } from "../orchestration/task-ledger.js"
import { STORE_UI_TOOLS } from "../store-panel-allowlist.js"

/** The store panel's catalog appId — http-server.ts's `GET /store` redirect
 *  target. The panel is self-served (never installed, never persisted to
 *  the daemon state), so no other identity is reachable. */
export const STORE_PANEL_APP_ID = storeApp.id ?? "@agentproto/store"

/**
 * Built-in apps that must be served on an origin of their own: never on the daemon's usual host, whatever `apps.isolated` says (even empty,
 * invalid or unreadable). The approvals panel is the first: it is served from `resolveBuiltinPanelUi` only (no MCP tool), and an installed app can never take its id.
 */
export const OWN_ORIGIN_PANEL_APPS: readonly string[] = [APPROVALS_PANEL_APP_ID]

/**
 * The ids a built-in app serves itself, so an installed app can never take one whatever it declares: the panels of their own origin,
 * and the approval page app — the page a card's button opens, which answers one request and holds nothing of its own to read.
 */
export const RESERVED_BUILTIN_APP_IDS: readonly string[] = [...OWN_ORIGIN_PANEL_APPS, APPROVAL_PAGE_APP_ID]

/** The approval page app's id, re-exported so the routes that serve or gate its page name it without importing the apps package. */
export { APPROVAL_PAGE_APP_ID }

/**
 * The reads a panel of `OWN_ORIGIN_PANEL_APPS` may make on its own host outside `/apps/<id>/…`: its app id, then the EXACT paths (GET, no query
 * in the path) the edge lets through for it (`http/edge.ts`). Nothing else is served there, and no write. The list of an id that is not in
 * `OWN_ORIGIN_PANEL_APPS` is never read.
 */
export const OWN_ORIGIN_PANEL_READS: Readonly<Record<string, readonly string[]>> = { [APPROVALS_PANEL_APP_ID]: ["/approvals/inbox", "/approvals/rules", "/approvals/rules/preview", "/approvals/rules/draft"] }

/**
 * The same reads, for the paths that carry an ID instead of being one fixed route: a card's link names one request, so
 * its page reads `GET /approvals/<id>` on its own host. The pattern names an approval id and nothing else — one path
 * segment, the daemon's own prefixes (`apr_` for a request, `apd_` for its decision), no `/`, no query — so a word that
 * merely looks like an id (`/approvals/Rules`) and the operator's routing table (`/approvals/routing`) are still refused
 * at the edge. What it reaches is narrower than the list the panel already reads, and the route's own
 * checks still decide what this reader may see.
 */
export const OWN_ORIGIN_PANEL_READ_PATTERNS: Readonly<Record<string, readonly RegExp[]>> = {
  [APPROVALS_PANEL_APP_ID]: [/^\/approvals\/ap[rd]_[A-Za-z0-9]{1,64}$/],
}

/**
 * The calls a panel of `OWN_ORIGIN_PANEL_APPS` may make with POST on its own host, outside `/apps/<id>/…`: its app id, then the EXACT paths. The edge lets
 * one through only from the panel's own origin (a browser sets `Origin` on a POST and a page cannot forge it), and the route behind it asks for the panel's
 * read grant. None of them writes a rule: they prepare a draft, send it for confirmation elsewhere, and cancel what the same grant sent.
 */
export const OWN_ORIGIN_PANEL_POSTS: Readonly<Record<string, readonly string[]>> = { [APPROVALS_PANEL_APP_ID]: ["/approvals/rules/draft", "/approvals/rules/draft/send", "/approvals/rules/draft/cancel"] }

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

interface BuiltinPanelDef {
  /** Catalog identity (`id`/`name`/`description`). */
  readonly handle: AppHandle
  /** The actually mounted MCP app (`id` is the tool id / resource slug). */
  readonly app: ReturnType<typeof makeBuiltinPanelApps>[number]
}

/**
 * Pair each builtin panel's catalog `AppHandle` with its mounted
 * `AgnoMcpApp`. One list, built once, so `makeBuiltinPanelApps` and
 * `builtinPanelCatalogEntries` can never drift apart — notably, the
 * session-chat widget is omitted from BOTH when the native app is installed
 * (the old index-based zip silently mis-paired entries once that happened).
 */
function builtinPanelDefs(ops: BuiltinPanelAppsOps): BuiltinPanelDef[] {
  const sessionChatNativeInstalled = ops.isSessionChatInstalled()
  const defs: BuiltinPanelDef[] = [
    {
      handle: sessionsPanelApp,
      app: makeSessionsPanelApp<SessionDescriptor>({ listSessions: ops.listSessions }),
    },
    {
      handle: agentsOverviewApp,
      app: makeAgentsOverviewApp<SessionDescriptor>({ listSessions: ops.listSessions }),
    },
    {
      handle: bureauSessionsApp,
      app: makeBureauSessionsApp<SessionDescriptor>({ listSessions: ops.listSessions }),
    },
    {
      handle: sessionStoryApp,
      app: makeSessionStoryPanelApp<SessionDescriptor>({ listSessions: ops.listSessions }),
    },
    // Live-session widget — resource ui://live_session/view, also bound to
    // `agent_start` via _meta.ui.resourceUri (agent-tools.ts) so a launch
    // auto-renders it.
    {
      handle: liveSessionApp,
      app: makeLiveSessionApp({ httpBaseUrl: ops.httpBaseUrl }),
    },
  ]

  // Session-chat widget — thin loopback-HTTP launcher for the installed
  // `@agentproto/session-chat` app's standalone UI (deep-linked iframe when
  // installed, install notice otherwise; see apps/src/session-chat).
  // Mounted ONLY when the native app isn't installed: once it is, its own
  // MCP Apps tool (`app_ui_session_chat`, app-ui-apps.ts) is the one and
  // only launch path — a strict-CSP host (Codex) can't fetch this
  // widget's loopback HTTP calls, so offering both would just add a
  // broken option next to the working one. `agent_start`'s launch-card
  // binding (agent-tools.ts) makes the matching choice.
  if (!sessionChatNativeInstalled) {
    defs.push({
      handle: sessionChatApp,
      app: makeSessionChatApp({
        httpBaseUrl: ops.httpBaseUrl,
        isSessionChatInstalled: ops.isSessionChatInstalled,
        // Hand every result a live embed token so a host-cached widget
        // (Claude Desktop's per-conversation srcdoc) re-arms itself
        // after a daemon restart instead of 403ing on its dead baked
        // token.
        mintEmbedToken: () => stableAppEmbedToken("agentproto_session_chat"),
      }),
    })
  }

  // Work-board widget — kanban over the Task ledger (see apps/src/
  // work-board). Read path only; writes go through task_claim/
  // task_update/task_create over the bridge, same as every other caller.
  defs.push({
    handle: workBoardApp,
    app: makeWorkBoardApp<TaskRecord>({ listTasks: ops.listTasks }),
  })

  // Reviews widget — a verdict list + detail view over the review ledger
  // (see apps/src/review-panel). Writes go through review_cancel/
  // review_run/review_pr/review_export over the bridge, same as every
  // other caller. Mounted only when a review runner is wired (always true
  // on the real daemon; `listReviews` is optional here so a test harness
  // building `makeBuiltinPanelApps` without one — e.g.
  // `builtinPanelCatalogEntries`'s stub ops below — still gets a
  // deterministic, small app list).
  if (ops.listReviews) {
    defs.push({
      handle: reviewPanelApp,
      app: makeReviewPanelApp({ listReviews: ops.listReviews }),
    })
  }

  // App Store widget — the browser/launcher over app_catalog + installed
  // apps (see apps/src/store). Initial snapshot only when the ops are
  // wired; writes (install/update/uninstall) always go through the SAME
  // MCP verbs every other caller uses — no second install path.
  if (ops.listCatalog && ops.listInstalled && ops.listUpdates) {
    defs.push({
      handle: storeApp,
      app: makeStoreApp({
        listCatalog: ops.listCatalog,
        listInstalled: ops.listInstalled,
        listUpdates: ops.listUpdates,
      }),
    })
  }

  return defs
}

/**
 * Build the builtin panel apps, ready to pass into `registerMcpApps`
 * alongside installed apps' UI panels.
 */
export function makeBuiltinPanelApps(
  ops: BuiltinPanelAppsOps,
): AgnoMcpApp<any, any>[] {
  return builtinPanelDefs(ops).map(def => def.app)
}

/** The appId of the first-party App Store app (published in the apps
 *  catalog) — the native replacement for the builtin `@agentproto/store`
 *  panel. Single source of truth; http-app-ui.ts re-exports it under its
 *  historical `INSTALLED_STORE_APP_ID` name. */
export const INSTALLED_STORE_APP_ID = "@agentproto/app-store"

export interface BuiltinPanelCatalogEntry {
  readonly appId: string
  readonly name: string
  readonly description: string
  readonly dir: string
  readonly category: "builtin"
  readonly installed: true
  /** Additive marker distinguishing a daemon builtin panel from an
   *  installable catalog app. */
  readonly builtin: true
  /** True when a full native app replaces this builtin fallback panel
   *  (`@agentproto/app-store` for the `@agentproto/store` widget).
   *  `app_catalog` hides fallback entries so the native app is the only
   *  store the operator sees. */
  readonly fallback?: true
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
  const handle = [sessionsPanelApp, agentsOverviewApp, bureauSessionsApp, sessionStoryApp, workBoardApp, reviewPanelApp, approvalsPanelApp, approvalPageApp].find(
    h => h.id === appId,
  )
  if (!handle?.ui) return undefined
  return { html: handle.ui.html, tools: handle.ui.tools ?? [] }
}

export interface BuiltinPanelCatalogOptions {
  /** Installed-app registry (AppRegistry-shaped) for the real fallback state:
   *  the session-chat widget is omitted when `@agentproto/session-chat` is
   *  installed with a UI block, and `@agentproto/store` is flagged fallback
   *  when `@agentproto/app-store` is installed with a UI block (a UI-less
   *  install cannot serve a page, so the builtin stays live). Omitted = no
   *  native apps. */
  readonly appRegistry?: { getApp(appId: string): { readonly ui?: unknown } | undefined }
}

export function builtinPanelCatalogEntries(
  options: BuiltinPanelCatalogOptions = {},
): BuiltinPanelCatalogEntry[] {
  const get = (appId: string) => {
    const registry = options.appRegistry
    if (!registry) return undefined
    try {
      const installedId = resolveInstalledAppId(registry, appId)
      return installedId === undefined ? undefined : registry.getApp(installedId)
    } catch {
      // Same fail-closed posture as index.ts's isSessionChatInstalled: a
      // registry lookup that throws must not claim the native app is live
      // (or break the catalog call).
      return undefined
    }
  }
  const sessionChatNativeInstalled = get(SESSION_CHAT_APP_ID)?.ui != null
  const storeNativeInstalled = get(INSTALLED_STORE_APP_ID)?.ui != null
  const defs = builtinPanelDefs({
    listSessions: () => [],
    httpBaseUrl: "http://127.0.0.1:0",
    isSessionChatInstalled: () => sessionChatNativeInstalled,
    listTasks: (boardId) => ({ boardId: boardId ?? "ws:default", tasks: [] }),
    // Always provided here so the review panel and the store are present in
    // this catalog call regardless of whether the real daemon happens to
    // have a review runner wired or any store ops at all.
    listReviews: async () => ({ total: 0, attestations: [] }),
    listCatalog: async () => [],
    listInstalled: () => [],
    listUpdates: () => [],
  })
  return defs.map(({ handle, app }) => {
    const slug = (handle.id ?? app.id).replace(/^@[^/]+\//, "")
    const fallback = handle.id === storeApp.id && storeNativeInstalled
    return {
      appId: handle.id ?? `@agentproto/${slug}`,
      name: handle.name ?? app.title,
      description: handle.description ?? app.description ?? app.title,
      dir: `packages/apps/src/${slug}`,
      category: "builtin",
      installed: true,
      builtin: true,
      ...(fallback ? { fallback: true as const } : {}),
      hasUi: true,
      hasArtifact: false,
      hasSkill: false,
      toolId: app.id,
      resourceUri: `ui://${app.id}/view`,
    }
  })
}
