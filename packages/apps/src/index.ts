/**
 * @agentproto/apps — a home for ready-made agentproto apps: agents
 * plus the workflows they run, each declared with
 * [`@agentproto/app`](../app).
 *
 * An app here is a plain `AppHandle`. Import one and use any subset of its
 * agents/workflows from your own host:
 *
 *   - in-process: `await mailTriage.toMastraAgents({ resolveModel })` and pick
 *     the agent(s) you want by id;
 *   - on disk: `await mailTriage.emit(dir)` to write the AGENT.md / WORKFLOW.md
 *     manifests for a runtime that loads from a workspace.
 *
 * Apps are generic (`@agentproto/…` ids, no product dependency), so any host
 * — including demo-app — can consume them. Each app lives in its own
 * folder (`mail-triage/`, `media-viewer/`, …) with `agents/` + `workflows/`, and is
 * re-exported here + as a subpath (`@agentproto/apps/<app>`).
 *
 * This package also carries the daemon-builtin panels (`sessions-panel`,
 * `agents-overview`, `bureau-sessions`, `session-story`, `live-session`,
 * `session-chat`, `work-board`) — @agentproto/runtime's house-app-quality UI
 * widgets. Each ships in two
 * forms: a real `AppHandle` (`agents: []`, UI-only — the catalog/emit/
 * `app_install` path, e.g. `sessionsPanelApp`) AND a separate
 * `make<Name>App(ops)` factory producing the `AgnoMcpApp` shape
 * @agentproto/runtime mounts directly at boot (see runtime's
 * builtin-apps.ts) — no `app_install` step required there. The two forms
 * coexist because the boot-time mount needs LIVE daemon closures
 * (`listSessions`, `httpBaseUrl`) that a static emitted `ui.html` snapshot
 * can't carry.
 */

export { mailTriage } from "./mail-triage/index.js"
export { mediaViewer } from "./media-viewer/index.js"
export { opsPanel } from "./ops-panel/index.js"
export { configApp } from "./config/index.js"
export { sessionViewer } from "./session-viewer/index.js"

export type {
  AgnoMcpApp,
  OpenAIAppDescriptor,
  OpenAIUiToolMetadata,
  OpenAIUiResourceMetadata,
  OpenAIDisplayMode,
  OpenAIAppUiExtension,
  OpenAIEntrypoint,
  OpenAIIcon,
} from "./mcp-app-types.js"
export { panelBridgeScript } from "./panel-bridge.js"
export { makeSessionsPanelApp, sessionsPanelApp } from "./sessions-panel/index.js"
export type { SessionsPanelOps, SessionsInput, SessionsOutput } from "./sessions-panel/index.js"
export { makeAgentsOverviewApp, agentsOverviewApp } from "./agents-overview/index.js"
export type { AgentsOverviewOps, AgentsOverviewInput, AgentsOverviewOutput } from "./agents-overview/index.js"
export { makeBureauSessionsApp, bureauSessionsApp } from "./bureau-sessions/index.js"
export type { BureauSessionsOps, BureauSessionsInput, BureauSessionsOutput } from "./bureau-sessions/index.js"
export { makeSessionStoryPanelApp, sessionStoryApp } from "./session-story/index.js"
export type { SessionStoryOps, SessionStoryInput, SessionStoryOutput } from "./session-story/index.js"
export { makeLiveSessionApp, liveSessionApp } from "./live-session/index.js"
export type { LiveSessionOps, LiveSessionInput, LiveSessionOutput } from "./live-session/index.js"
export {
  makeSessionChatApp,
  sessionChatApp,
  sessionChatAppUrl,
  SESSION_CHAT_APP_ID,
  SESSION_CHAT_FALLBACK_HTML,
  sessionChatEmbedHtml,
} from "./session-chat/index.js"
export type {
  SessionChatOps,
  SessionChatInput,
  SessionChatOutput,
} from "./session-chat/index.js"
export {
  RENAMED_APPS,
  canonicalAppId,
  appIdAliases,
  isSameApp,
  resolveInstalledAppId,
} from "./renamed-apps.js"
export { makeWorkBoardApp, workBoardApp } from "./work-board/index.js"
export { approvalsPanelApp, APPROVALS_PANEL_APP_ID } from "./approvals/index.js"
export { approvalPageApp, APPROVAL_PAGE_APP_ID } from "./approval-page/index.js"
export type { WorkBoardOps, WorkBoardInput, WorkBoardOutput } from "./work-board/index.js"
export { makeStoreApp, storeApp } from "./store/index.js"
export type { StoreOps, StoreInput, StoreOutput } from "./store/index.js"
export { makeReviewPanelApp, reviewPanelApp } from "./review-panel/index.js"
export type { ReviewPanelOps, ReviewPanelInput, ReviewPanelOutput } from "./review-panel/index.js"
