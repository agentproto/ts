# A screen reads another app; hiding an app from the launcher

## Reading a tool another app exposes

`window.McpApp`'s `callTool(name, args)` has no app parameter, so the bridge
cannot be pointed at another app. What a screen can reach depends on how it is
displayed. Cases marked "tested" have a test in
`packages/runtime/src/__tests__/app-cross-app-read-http.test.ts` (or
`packages/cli/src/__tests__/app-serve.test.ts`); the others are read from the
code only.

| Display | Reading another app's `access: read` exposed tool |
| --- | --- |
| Page at `GET /apps/:appId/ui` (same origin, local) | **Not through `McpApp`.** The bridge posts to `./tool-call`, its own app's route, and an `app_tool_call` meta-call naming another app is refused with 400 (tested). A page script that does its own same-origin `fetch('/apps/<other>/tool-call', { body: { tool, args } })`, with no bearer, reaches the other app's `exposes.tools`: `read` answers, `write` is refused (tested). |
| Same page over the tunnel | The call needs the daemon bearer (401 without it, tested). |
| Telegram link session | Impossible: the token opens only its own app's route, and there it is limited to `ui.toolScope` (tested). |
| Paired device | By code reading only: the device token is checked against its grant per route app id, so a raw `fetch` to another granted app's route is accepted; the bridge itself still posts to its own app. Not tested. |
| MCP panel inside a host | `callTool` is a `tools/call` sent to the host, which sends it to the daemon's `/mcp`, where an exposed read tool is registered as `<prefix>_<name>` (tested on the gateway). Whether the host forwards a tool name the panel's own app does not own is the host's policy; not tested. |
| `agentproto app serve` / `app dev` | `callTool(name)` is forwarded to the daemon's `/mcp` by tool name. With `ui.tools` declared, only listed names pass; with none, every name does (tested). The `app_tool_call` verb on `/mcp` does not open `exposes.tools`. |

Rules applied by the `tool-call` route to an `exposes.tools` entry
(`exposedCallRefusal`, `packages/runtime/src/apps/tools.ts`): `access: read`
answers under the default `defaults.apps.exposedTools: "read"`; `write` and
`approve` need a caller session that opted in or was granted the tool; `off`
refuses everything; deny and allow lists still apply.

Nothing here writes into another app from a screen, and the bridge has no new
method. Reading through `McpApp` itself would need a bridge change, which is not
part of this page.

## Hiding an app from the launcher

`ui.hidden: true` in APP.md (or `defineApp({ ui: { hidden: true } })`) leaves
the app out of the panel launcher without uninstalling it:

```yaml
ui:
  path: .agentproto/ui/index.html
  hidden: true
```

A hidden app keeps its tools, routines and data, and stays in `app_list`.
Absent or `false`, nothing changes. The value must be a boolean. It is
validated by `defineApp`, kept at install and resync, and carried on
`app_list` records (`full: true`) as `ui.hidden`.

Surfaces that read it: the installed-panel list the daemon mounts as
`app_ui_<slug>` MCP panels (`makeInstalledAppUiApps`) and the editor
extension's open-panel pickers (`appsWithUi`). The extension's installed-apps
tree still shows the app.
