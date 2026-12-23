# A screen reads another app; hiding an app from the launcher

## Reading a tool another app exposes

A screen (the HTML an app ships under `ui`) talks to the daemon through
`window.McpApp`, which posts to `POST /apps/:appId/tool-call`. The `:appId` in
that path decides whose rules apply, so a screen can target another installed
app's id.

When the target app lists the tool in `exposes.tools`, the route
(`performAppToolCall`, `packages/runtime/src/apps/tools.ts`) checks it with
the same rules as the MCP gateway (`exposedCallRefusal`):

- `access: read` answers, under the default `defaults.apps.exposedTools: "read"`;
- `access: write` and `access: approve` are refused unless the request carries
  a caller session that opted in or was granted the tool;
- `off` refuses everything; the deny and allow lists still apply.

Writing into another app from a screen is not opened by this. The test
`packages/runtime/src/__tests__/app-cross-app-read-http.test.ts` shows both
sides on two made-up apps.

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
`app_list` records as `ui.hidden`.

Surfaces that read it: the installed-panel list the daemon mounts as
`app_ui_<slug>` MCP panels (`makeInstalledAppUiApps`) and the editor
extension's open-panel pickers (`appsWithUi`). The extension's installed-apps
tree still shows the app.
