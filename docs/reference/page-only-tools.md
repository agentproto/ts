# Tools reserved to an app's own page

`ui.tools` lists what an app's page may call, and `app_tool_call` opens the same
list to an agent session. `ui.pageTools` is the other list: tools the page may
call and a session may not.

```yaml
ui:
  path: .agentproto/ui/index.html
  tools: [list-notes]       # the page and a session
  pageTools: [panel-note]   # the page only
```

## Rules

- Each entry is a tool the app bundles itself (`.agentproto/tools/<id>/TOOL.md`).
  An `imported:` id, `app_tool_call`, `app_link_mint` or an id starting with
  `approval` is refused when the app is defined; a name that is one of the
  daemon's own tools is refused when the app is installed. Whatever a hand-written
  record says, the daemon only ever runs the app's own bundled tool for such an id:
  never a daemon tool, an imported tool, or the install preview of `app_install`.
- An id is in no other list: not in `ui.tools`, `ui.renders`, `ui.toolScope` or
  `exposes.tools`. `defineApp` refuses it.
- The list is separate from `ui.tools` on purpose: a daemon that does not know
  the field sees the tool in no list and refuses every caller.
- The field is written to APP.md, read back, kept at install and resync, and
  kept across a restart of the daemon.

## Who may call

The daemon refuses by default. Only the page's own route, `POST
/apps/:appId/tool-call`, opens a page-only tool, and only for a request that
names no session: no query claim, no session header, no session credential, no
operator grant. Every other door refuses it, and the refusal says the tool is
reserved to the app's own page. It is answered as an error result like any other
refusal of `app_tool_call`.

| Door | Page-only tool |
| --- | --- |
| Page served at `/apps/:appId/ui`, through `window.McpApp` (`callTool(name)` or the one-level `app_tool_call` meta-call) | runs |
| `app_tool_call` MCP verb, with or without a session | refused |
| Route called with a session named or proved | refused |
| Page opened with an operator grant (a session's page) | refused |
| Page shown by a conversation host (the MCP-Apps iframe; its bridge sends `tools/call` to the host, which sends it to the daemon's `/mcp`) | refused: the only way in there is the `app_tool_call` verb, and a bundled tool is not registered on `/mcp` |
| `agentproto app serve` | refused: it forwards by tool name to `/mcp`, passes only `ui.tools` when declared, and `/mcp` has no such tool |
| Link token | refused |
| Paired device | refused in this version |
| Another app's page (`ui.crossApp`) | refused |
| `exposes.tools`, the `/mcp` gateway, `agentproto mcp-app` | never registered, never served |
| Workflow step, routine, cron | not handed the tool |
| `app_list` | the field is left out of what an agent reads |

A tool listed here and also, by a hand-written record, in `ui.tools`,
`exposes.tools` or `ui.toolScope` stays reserved: the refusal wins at every door.
The tool's own approval policy is unchanged: a page-only tool that asks for an
approval still asks.

A page that carries a session is refused: a page opened through an operator
grant, or a request that names a session. The person sees the refusal message
in the call's error.

## Limit

The daemon knows whether a call names a session; it does not prove that a person
clicked. A local program that posts to the page route without naming a session is
not stopped by this field.

Proof of an operator is not a choice of the app. When the daemon operator lists
the app in `AGENTPROTO_OPERATOR_APPS`, a page without a grant is refused its
page-only tools and a page with a grant belongs to a session, so it is refused
too.
