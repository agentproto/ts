import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `packages/apps/src/{sessions-panel,agents-overview,bureau-sessions,
 * session-story,session-chat,live-session,work-board,review-panel,store}/index.ts`
 * (input schema and `execute()` of each panel), `builtin-apps.ts` (wiring).
 */
export const panelsToolDoc = defineToolFamilyDoc({
  family: "panels",
  title: "Built-in UI panels",
  summary:
    "Open the daemon's built-in interactive panels (sessions, agents overview, session story and chat, live session, work board, reviews, app store) from a client that can render MCP apps.",
  whenToUse: [
    "Show a person a live view of sessions, a session's story, the work board, the review ledger or the app store, instead of dumping JSON.",
    "Get the initial data snapshot a panel starts from, without a UI.",
  ],
  workflow: [
    "Call the panel tool; a client that renders MCP apps shows the interface, and every other client gets the snapshot JSON.",
    "The panel then polls the daemon's ordinary tools itself (`session_list`, `task_list`, `review_ledger`, ...), so anything it shows can also be read by calling those tools directly.",
    "Actions inside a panel (claim a task, cancel a review, install an app) go through the same tools any caller uses, with their own confirmations.",
  ],
  cliCommands: [],
  seeAlso: ["session-lifecycle", "tasks", "review", "ap-apps", "terminals"],
  tools: {
    agentproto_sessions: {
      effect: "read",
      examples: [
        {
          label: "Open the panel on running sessions only",
          args: { filter: "running" },
          outcome: "Returns `{ sessions }` with the live agent and terminal sessions, and renders the panel.",
        },
        {
          label: "Include recent sessions",
          args: { filter: "all" },
          outcome: "Same, with recent ended sessions too (the default).",
        },
      ],
      returns: "`sessions`: the registry's session descriptors for the filter.",
      pitfalls: ["Raw shell command runs are a log, not sessions, and do not appear here: use `command_list`."],
    },
    agentproto_agents_overview: {
      effect: "read",
      examples: [
        {
          label: "Open the plain-language agent cards",
          args: {},
          outcome: "Returns `{ sessions }` for `all` (running and recent) and renders one card per session.",
        },
        {
          label: "Only live sessions",
          args: { filter: "running" },
          outcome: "Returns `{ sessions }` limited to alive sessions.",
        },
      ],
      returns: "`sessions`.",
      pitfalls: [
        "Cards get their one-sentence summary and coarse state from `summarize_session`, called per visible session by the panel: opening the panel makes those calls, the tool itself only returns the list.",
        "The panel's own labels are French.",
      ],
    },
    agentproto_session_story: {
      effect: "read",
      examples: [
        {
          label: "Open the story of one session",
          args: { sessionId: "<session-id>" },
          outcome: "Returns `{ sessionId }`; the panel loads that session's transcript and folds it into chapters and steps.",
        },
        {
          label: "Open the session picker",
          args: {},
          outcome: "Returns `{ sessions }` (all sessions) for the picker.",
        },
      ],
      returns: "`{ sessionId }` when one is given, else `{ sessions }`.",
      pitfalls: ["The panel includes a composer that sends prompts into the session, so opening it on someone else's session lets its user drive that session."],
    },
    agentproto_session_chat: {
      effect: "read",
      examples: [
        {
          label: "Deep-link the chat to a session",
          args: { sessionId: "<session-id>" },
          outcome: "Returns `{ installed, url, embedToken? }`; when the chat app is installed, `url` is its standalone link to that session.",
        },
        {
          label: "Open the chat with its session picker",
          args: {},
          outcome: "Same, without a session selected.",
        },
      ],
      returns: "`installed`, `url` (null when not installed), `embedToken` when available, and `storeUrl` when the chat app is missing.",
      pitfalls: [
        "It is a launcher for the separate session-chat app: when that app is not installed the panel only shows install instructions and `storeUrl` points at the App Store entry.",
      ],
    },
    live_session: {
      effect: "read",
      examples: [
        {
          label: "Watch the newest running session",
          args: {},
          outcome: "Returns `{ sessionId, httpBaseUrl }` with `sessionId` unset; the panel picks the newest running session from the live tree.",
        },
        {
          label: "Attach to a known session",
          args: { sessionId: "<session-id>" },
          outcome: "The panel attaches to that session (id or name) directly.",
        },
      ],
      returns: "`sessionId` (when given) and the daemon's `httpBaseUrl`, which the panel uses for its event stream.",
    },
    agentproto_work_board: {
      effect: "read",
      examples: [
        {
          label: "Open the caller's default board",
          args: {},
          outcome: "Returns `{ boardId, tasks }` for the default board (a session tree's `tree:<root>` or the operator's `ws:<slug>`).",
        },
        {
          label: "Open a named workspace board",
          args: { boardId: "ws:my-workspace" },
          outcome: "Returns that board's tasks as a kanban.",
        },
      ],
      returns: "`boardId` (always echoed) and the full task records, including `verification`.",
      pitfalls: ["Cards write through `task_claim`, `task_update` and `task_create`; a gate-passed done is shown apart from a self-reported one."],
    },
    agentproto_reviews: {
      effect: "read",
      examples: [
        {
          label: "Open the review ledger for one repository",
          args: { repoRemote: "github.com/example/project" },
          outcome: "Returns `{ total, attestations }` scoped to that remote, running reviews included.",
        },
        {
          label: "Scope to the reviews one session asked for",
          args: { requesterSessionId: "<session-id>" },
          outcome: "Returns only that requester's reviews in the snapshot.",
        },
      ],
      returns: "`total`, `attestations` (the same body `review_ledger` returns) and `focusRunId` when a `runId` was passed.",
      pitfalls: [
        "`cwd`, `repoRemote` and `requesterSessionId` scope only the initial snapshot: the panel's own live view re-polls unscoped.",
        "`runId` is informational on the snapshot and only echoed back as `focusRunId`.",
      ],
    },
    agentproto_store: {
      effect: "read",
      examples: [
        {
          label: "Open the app store",
          args: {},
          outcome: "Returns `{ catalog, installed, updates, warnings? }`: what `app_catalog`, `app_list` and `app_updates` answer.",
        },
        {
          label: "Restrict the catalog to one source",
          args: { catalogUrl: "https://example.com/catalog.json" },
          outcome: "Same, with catalog rows from that source only.",
        },
      ],
      returns: "`catalog`, `installed`, `updates`, and `warnings` from failing catalog sources.",
      pitfalls: [
        "A failing catalog source becomes a warning, never an error.",
        "Installing from the panel shows an explicit confirmation dialog that a person must accept; direct tool callers use `app_install` instead.",
      ],
    },
    agentproto_bureau_sessions: {
      effect: "read",
      examples: [
        {
          label: "List browser sessions",
          args: { filter: "all" },
          outcome: "Returns `{ sessions }` limited to sessions of kind `browser`, normally an empty list.",
        },
      ],
      returns: "`sessions` of kind `browser`.",
      pitfalls: [
        "Legacy panel: it lists browser sessions of a retired path and is normally empty. It says nothing about the browser server the `browser_*` tools relay to.",
        "To see that server, use its own overview tools through `mcp_imported_call`, or the `browser` tools of this daemon.",
      ],
    },
  },
})
