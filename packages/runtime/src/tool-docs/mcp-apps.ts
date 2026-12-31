import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `mcp/app-host-tools.ts` (the three tools), `mcp/apps-host.ts`
 * (resolution, caching), `tool-profiles.ts` (profiles).
 */
export const mcpAppsToolDoc = defineToolFamilyDoc({
  family: "mcp-apps",
  title: "MCP Apps host (UI of other MCP servers)",
  summary:
    "Host the interactive UI an MCP server ships: find which of its tools declare a `ui://` view, read the view, and relay the view's own tool calls.",
  whenToUse: [
    "A session used an MCP server whose tools declare a UI and a client needs to render it.",
    "A rendered MCP App iframe asks to call a tool of its server.",
  ],
  workflow: [
    "Call `mcp_app_ui_index {sessionId, server}` with the server name as the harness shows it (`acme` in `mcp__acme__...`); read `tools[]` for `resourceUri` values.",
    "Call `mcp_app_ui_read` with one of those `resourceUri` values to get the HTML and its `csp` and `permissions`.",
    "When the iframe calls a tool, forward it with `mcp_app_tool_call`, passing the `originToolCallId` of the card that hosts the iframe.",
  ],
  cliCommands: [],
  seeAlso: ["mcp-import", "ap-apps"],
  tools: {
    mcp_app_ui_index: {
      effect: "read",
      examples: [{ label: "Find the UI tools of a server", args: { sessionId: "sess_example", server: "acme" }, outcome: "Returns `{server, status, tools, appOnlyTools, allToolNames, notAppVisibleTools}`; `status` is `ok`, `unresolved`, `unreachable`, `auth_required` or `refused` (the server answered 403 to this action)." }],
      returns: "`tools[]` with their `resourceUri`, and `status`.",
      pitfalls: [
        "The server is looked up in the session's scope in this order: session config, project, user, imports.",
        "The result is cached; a failure is retried at most once a minute, and failures are reported in-band (`status`, `error`), never as a tool error.",
      ],
    },
    mcp_app_ui_read: {
      effect: "read",
      examples: [{ label: "Read one view", args: { sessionId: "sess_example", server: "acme", resourceUri: "ui://acme/dashboard" }, outcome: "Returns `{resourceUri, html, mimeType, csp?, permissions?, prefersBorder?, domain?}`." }],
      returns: "`html` and the `csp` and `permissions` the iframe must be sandboxed with.",
      pitfalls: ["Only a `resourceUri` that `mcp_app_ui_index` returned for that server is accepted; anything else comes back as `{error, status}`."],
    },
    mcp_app_tool_call: {
      effect: "external",
      examples: [{ label: "Relay an iframe's tool call", args: { sessionId: "sess_example", server: "acme", tool: "refresh_data", args: { id: 1 }, originToolCallId: "toolu_example" }, outcome: "Returns the upstream result verbatim; the call is recorded on the session as `mcp_app_tool_call`." }],
      returns: "The upstream `CallToolResult`, or `{isError: true, content}` when refused.",
      pitfalls: [
        "It is for calls made by the UI, not by the model. Not available to a session of an app.",
        "`tool` must be visible to apps (`_meta.ui.visibility` does not exclude `app`; the default is model and app) or be the tool whose card hosts the iframe; `tool` is the server's own name, not namespaced.",
        "When the server is an import, or has the name or the address of one, the call is also decided like a `mcp_imported_call`: the import's `allowTools`, then the call guard (approvals), for the session that makes the call.",
        "A session that names another session's `sessionId` needs the right to drive it (all three verbs); one that reaches this daemon does so only under its own identity.",
      ],
    },
  },
})
