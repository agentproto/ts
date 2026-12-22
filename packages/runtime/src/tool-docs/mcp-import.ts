import { defineToolFamilyDoc } from "./types.js"

/**
 * Sources: `session-tools.ts` (all seven tools), `mcp/imports.ts` (allow-list),
 * `tool-profiles.ts` (profiles), `commands/mcp.ts` in the CLI (verbs).
 */
export const mcpImportToolDoc = defineToolFamilyDoc({
  family: "mcp-import",
  title: "Imported MCP servers",
  summary:
    "Find MCP servers already configured in other agent tools, import the ones the user wants into the daemon, then list their tools and call them through the daemon.",
  whenToUse: [
    "The user has an MCP server set up in another tool (claude-code, cursor, goose) and you want to use it without asking them to configure it again.",
    "List, call or remove the MCP servers the daemon already imported.",
    "Check which imported servers are connected and how many tools each exposes.",
  ],
  workflow: [
    "Call `mcp_discovered_list` and pick an entry; its `id` is the `sourceMcpId`.",
    "After the user agrees, call `mcp_import {sourceMcpId}`; the import is keyed by that id and has an `alias`.",
    "Call `mcp_imported_tool_list {alias, full: true}` to read each tool's `inputSchema`, then `mcp_imported_call {alias, toolName, args}`.",
    "Check the connection with `mcp_imported_status`; remove with `mcp_imported_remove {id}`.",
  ],
  cliCommands: [
    {
      verb: "mcp",
      command: "agentproto mcp mount-default claude-code <importId>",
      note: "Makes every future spawn of that adapter mount the given imports natively, with their own tool names. No MCP tool.",
    },
    {
      verb: "mcp",
      command: "agentproto mcp migrate-secrets",
      note: "Dry run by default: moves header and env secrets of imports into the keychain (`--apply` to do it). No MCP tool.",
    },
  ],
  seeAlso: ["mcp-apps", "skill-import", "ap-import-mcp", "ap-apps"],
  tools: {
    mcp_discovered_list: {
      effect: "read",
      examples: [
        { label: "List what other tools configured", args: {}, outcome: "Compact entries `{id, source, scope, name, type}` from claude-code, cursor and goose." },
        { label: "Full entries", args: { full: true, limit: 20 }, outcome: "Adds command, args, env, headers and url; may contain secrets, so avoid logging it." },
      ],
      returns: "`mcps[].id`, to pass as `sourceMcpId` to `mcp_import`; `nextCursor` for more.",
      pitfalls: ["Read-only: it never changes the other tools' config. Ids contain the source scope and path, so copy them exactly."],
    },
    mcp_import: {
      effect: "write",
      examples: [
        { label: "Import a discovered server", args: { sourceMcpId: "claude-code:project:/path/to/repo:chrome-devtools" }, outcome: "Stores a snapshot and returns the entry (`id`, `alias`, `addedAt`, snapshot), plus `warnings` when something was off." },
        { label: "Import with a tool allow-list", args: { sourceMcpId: "claude-code:project:/path/to/repo:chrome-devtools", alias: "devtools", allowTools: ["list_*", "take_snapshot"] }, outcome: "Only matching tools are visible and callable through every path to this import." },
      ],
      returns: "The entry's `id` (for `mcp_imported_remove`) and `alias` (for `mcp_imported_tool_list` and `mcp_imported_call`).",
      pitfalls: [
        "Ask the user first: importing lets the daemon run that server's command or reach its URL on your behalf. The tool itself does not ask.",
        "The id must come from a fresh `mcp_discovered_list`; an unknown id is refused.",
        "Re-importing without `allowTools` keeps the existing list; the pooled connection is dropped so the next read reconnects.",
        "`allowTools` accepts exact names or `*` patterns.",
        "`callTimeoutMs` raises or lowers that import's per-call timeout (1000 to 3600000 ms, default 60 s); a re-import without it keeps the existing value, and `callTimeoutMs: null` clears it back to the default.",
        "After a call detaches (it returns a `jobId` and you are prompted later), the import's `callTimeoutMs` still applies; with none set, a call that may detach gets a 30 minute limit that restarts on each progress notification, instead of 60 s.",
      ],
    },
    mcp_imported_list: {
      effect: "read",
      examples: [
        { label: "List imports", args: {}, outcome: "Compact entries `{id, alias, addedAt, source, name, type}`." },
        { label: "Full snapshot", args: { full: true }, outcome: "Includes the snapshot (command, args, env, headers)." },
      ],
      returns: "`imports[].alias` and `.id`.",
    },
    mcp_imported_status: {
      effect: "read",
      examples: [{ label: "See what is connected", args: {}, outcome: "Returns `{ imports }` with each import's connection status, transport type and tool count; connect errors show in `lastError`." }],
      returns: "Per-import status; imports that were never used show as not yet connected.",
      pitfalls: ["It is refused when the daemon runs without its MCP proxy."],
    },
    mcp_imported_tool_list: {
      effect: "read",
      examples: [
        { label: "Names and descriptions", args: { alias: "devtools" }, outcome: "Compact `{name, description}` entries." },
        { label: "With input schemas", args: { alias: "devtools", full: true, limit: 10 }, outcome: "The upstream descriptors verbatim, `inputSchema` included." },
      ],
      returns: "`tools[].name`, to pass as `toolName`, and `inputSchema` with `full: true`.",
      pitfalls: [
        "The first call connects to the server; a stdio server started by `npx` takes about 1 to 2 seconds, an http or sse one under 100 ms.",
        "Tools outside the import's `allowTools` are hidden.",
      ],
    },
    mcp_imported_call: {
      effect: "external",
      examples: [
        { label: "Call an upstream tool", args: { alias: "devtools", toolName: "take_snapshot", args: {} }, outcome: "Returns the upstream result verbatim, including its own `isError` flag." },
      ],
      returns: "The upstream `CallToolResult` (`content`, `isError?`).",
      pitfalls: [
        "`toolName` is the server's own name, not a namespaced one.",
        "The daemon does not validate `args`; the upstream does, and its error comes back as the result.",
        "A tool outside `allowTools`, an unknown alias or a connection failure is returned as a tool error naming the alias and tool.",
      ],
    },
    mcp_imported_remove: {
      effect: "write",
      examples: [
        { label: "Remove an unused import", args: { id: "claude-code:project:/path/to/repo:chrome-devtools" }, outcome: "Returns `{ok: true, id}`." },
        { label: "Remove one still mounted", args: { id: "claude-code:project:/path/to/repo:chrome-devtools", confirmInUse: true }, outcome: "Removes it even though live sessions mount it." },
      ],
      returns: "`{ok, id}`.",
      pitfalls: ["Without `confirmInUse`, an import mounted by live sessions is refused with `{error: \"import_in_use\", sessionIds}`. `id` is the import id, not the alias."],
    },
  },
})
