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
    "The user has an MCP server set up in another supported local tool or editor and you want to use it without asking them to configure it again.",
    "List, call or remove the MCP servers the daemon already imported.",
    "Check which imported servers are connected and how many tools each exposes.",
  ],
  workflow: [
    "Call `mcp_discovered_list` and pick an entry; its `id` is the `sourceMcpId`.",
    "After the user agrees, call `mcp_import {sourceMcpId}`; the import is keyed by that id and has an `alias`.",
    "Call `mcp_imported_tool_list {alias, full: true}` to read each tool's `inputSchema`, then `mcp_imported_call {alias, toolName, args}`.",
    "Check the connection with `mcp_imported_status`; remove with `mcp_imported_remove {id}`.",
    "When a server answers `auth_required` (or `mcp_imported_status` shows `authRequired`), a person has to sign in: call `mcp_login_start {alias}`, give them the `authorizationUrl`, then `mcp_login_complete {loginId}` until it says `connected`. If their browser is on another device, ask for the address it ended on and pass it as `callbackUrl`.",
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
        { label: "List what other tools configured", args: {}, outcome: "Compact entries `{id, source, scope, name, type}` (plus `envNames` and `loaderEnv`, names only, when it sets variables) from supported local agent tools and editors." },
        { label: "Full entries", args: { full: true, limit: 20 }, outcome: "Adds command, args, env, headers and url; secret values are redacted in the answer." },
      ],
      returns: "`mcps[].id`, to pass as `sourceMcpId` to `mcp_import`; `nextCursor` for more.",
      pitfalls: ["Read-only: it never changes the other tools' config. Ids contain the source scope and path, so copy them exactly."],
    },
    mcp_import: {
      effect: "write",
      examples: [
        { label: "Import a discovered server", args: { sourceMcpId: "claude-code:project:/path/to/repo:chrome-devtools" }, outcome: "Stores a snapshot and returns the entry (`id`, `alias`, `addedAt`, snapshot), plus `envNames`, `loaderEnv` and `warnings` when something was off." },
        { label: "Import with a tool allow-list", args: { sourceMcpId: "claude-code:project:/path/to/repo:chrome-devtools", alias: "devtools", allowTools: ["list_*", "take_snapshot"] }, outcome: "Only matching tools are visible and callable through every path to this import." },
      ],
      returns: "The entry's `id` (for `mcp_imported_remove`) and `alias` (for `mcp_imported_tool_list` and `mcp_imported_call`).",
      pitfalls: [
        "Ask the user first: importing lets the daemon run that server's command or reach its URL on your behalf.",
        "A stdio server the daemon has not accepted yet waits for the owner's yes (up to 10 minutes) before anything is saved; a session cannot answer it. Only the operator's own tools, outside a workflow step and not an app's page, are not asked.",
        "The id must come from a fresh `mcp_discovered_list`; an unknown id is refused.",
        "`allowTools` accepts exact names or `*` patterns; re-importing without it keeps the existing list, and the pooled connection is dropped so the next read reconnects.",
        "`callTimeoutMs` raises or lowers that import's per-call timeout (1000 to 3600000 ms, default 60 s); a re-import without it keeps the existing value, and `callTimeoutMs: null` clears it back to the default. A detached call keeps this limit; with none set, a call that may detach gets 30 minutes (restarted by progress) instead of 60 s. Not available to a session of an app.",
      ],
    },
    mcp_imported_list: {
      effect: "read",
      examples: [
        { label: "List imports", args: {}, outcome: "Compact entries `{id, alias, addedAt, source, name, type}`, plus `serverIdentity` when it can be named." },
        { label: "Full snapshot", args: { full: true }, outcome: "Includes the snapshot (command, args, env, headers, url); secret values are redacted in the answer." },
      ],
      returns: "`imports[].alias` and `.id`; `imports[].serverIdentity`, an `hmac-sha256:` fingerprint of the connection the import resolves to (the value an approval rule's `server.identity` compares), absent when it is unknown.",
      pitfalls: [
        "`serverIdentity` covers how the server is started or reached, not what the program does; moving an installation changes it and the rule written on the old value no longer applies. It is computed under a key of this installation, so it means nothing on another machine, and it is never written back to the imports file.",
        "What a variable, an argument or a header holds is part of it, under that key, and is never shown; a value a `secretRefs` entry fills enters as the reference alone. Two imports of one address that use two OAuth accounts share one value.",
        "An import whose identity cannot be named — a `live` source that is gone, a value that hides a credential, a tool a local-file action handles — has none, and a rule on that fact then does not apply.",
      ],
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
        "A stdio server whose command, args, cwd or env changed since it was accepted asks the owner again before it starts.",
        "A server that is the daemon itself answers the operator and paired devices only, outside a workflow step and not from an app's page.",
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
        "A registry owner's app page calls under its owner-opening account. The import guard refuses approvals and local file resolution on that route.",
        "On the official Google Drive HTTP import (drivemcp.googleapis.com/mcp/v1), `share_file` runs only through the relay, and only when `mcp.driveShare` binds that import: local rules apply first, then the daemon owner confirms the service's question on Telegram (one decision) before the single confirmation response is sent; if the local rules, grants or pin change while the card is open, a new card is opened. A completion, with or without a question, is a success only when the result carries the documented `shareableLink` (or a permission identifier), no `error` field and no free text; otherwise it is `effect: \"unknown\"`. A completion without a question, or a first call whose answer is never read, also closes `share_file` until the daemon restarts, and the owner is told on Telegram which file and address (sent later if Telegram cannot be reached). First calls to the service go one at a time; a first call left unread by a stopped daemon closes `share_file` at the next start. An HTTP 400, 401, 403, 404 or 429 from the service means nothing was shared, and `share_file` stays open. A new login of the import while the card is open closes the attempt. The relay covers only a plain ASCII emailAddress (letters, digits, . _ + - and @) + role reader|commenter|writer + optional expirationTime on a file/folder id made of letters, digits, - and _; other shapes are refused before sending.",
        "If a share_file outcome is uncertain (`effect: \"unknown\"`), do not retry. Check with the person before a further action.",
      ],
    },
    mcp_login_start: {
      effect: "write",
      examples: [
        { label: "Connect an imported server", args: { alias: "shop" }, outcome: "Returns `{loginId, alias, status: \"pending\", expiresAt, authorizationUrl, instruction}`." },
      ],
      returns: "`loginId` (for the next two tools), the `authorizationUrl` to give the person, and `instruction`, the sentence to relay.",
      pitfalls: [
        "A person must open the link and approve; you never do it for them. The link carries the OAuth `state`: give it to that person only and do not write it to notes or logs.",
        "The server must already be imported. One connection per import at a time (`login_in_progress` returns the open `loginId`); at most 8 at once. It expires by itself (10 minutes by default).",
        "The same route exists for the operator: `POST /mcps/login`, which refuses a session.",
      ],
    },
    mcp_login_complete: {
      effect: "write",
      examples: [
        { label: "Wait for the approval", args: { loginId: "<loginId>" }, outcome: "Waits up to 20 s and returns `{status}`: `pending` (call again), `connected` with the server's `tools`, `denied`, `failed`, `expired` or `cancelled`." },
        { label: "Hand over the pasted address", args: { loginId: "<loginId>", callbackUrl: "http://127.0.0.1:33418/callback?code=…&state=…" }, outcome: "Uses it once, then reports the outcome." },
      ],
      returns: "`{loginId, alias, status, expiresAt, tools?, grantedScope?, message?}`; never a code, a state or a token.",
      pitfalls: [
        "`callbackUrl` is the address the person's browser ended on after approving (it starts with http://127.0.0.1 and may not load). It is a credential in flight: use it once, do not repeat it. A wrong or replayed one ends the connection (`failed`); start again.",
        "A finished connection answers `already_finished` to a second `callbackUrl`.",
      ],
    },
    mcp_login_cancel: {
      effect: "write",
      examples: [{ label: "Give up", args: { loginId: "<loginId>" }, outcome: "Returns the session with `status: \"cancelled\"`; its link stops working." }],
      returns: "The session view; a finished one is returned unchanged.",
      pitfalls: ["`loginId` is forgotten five minutes after the connection ends (`unknown_login`)."],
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
