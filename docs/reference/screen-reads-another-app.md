# A screen calls another app; hiding an app from the launcher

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

`callTool` cannot target another app. A screen reaches another app's declared
tools through `callAppTool`, below.

## Calling a declared tool of another app: `ui.crossApp`

An app's screen can call chosen tools of another installed app, read or write,
once its APP.md says so. The declaration is its own field, distinct from
`requires.apps`, and it names tools, never workflows:

```yaml
ui:
  path: .agentproto/ui/index.html
  crossApp:
    - app: "@acme/ledger-box"
      tools: ["imported:fake/list_entries", "imported:fake/add_entry"]
```

On the page served at `GET /apps/:appId/ui`, `window.McpApp.connect()` returns
a bridge with `callAppTool(appId, tool, args)` (`@agentproto/app-client`'s
`connection.callAppTool` wraps it). It posts to the screen's own route,
`POST /apps/<own app>/tool-call?crossApp=<target app>`, with `{ tool, args }`.
`callTool` and the `app_tool_call` meta-call do not change, and the meta-call
naming another app still gets a 400.

**The daemon accepts the call only when all of these hold**, decided on the
server (`decideCrossAppCall`, `apps/cross-app/decide.ts`):

1. the calling app lists the target app and the tool in `ui.crossApp`;
2. the target app lists the tool in `exposes.tools`;
3. if the tool is `access: write`, the target app also lists it in its own
   `ui.tools`, which means its author already opened that tool to a page. An
   exposed `write` tool outside the target's `ui.tools` is refused, with a
   message that says so;
4. `access: approve` tools are refused across apps in this version;
5. no link-session token and no device token rode on the request (always
   refused, even for the screen's own app: the call is refused, not narrowed).

The call then takes the route a direct `POST /apps/<target>/tool-call` takes,
with every gate evaluated for the target app and never for the caller: the
browser-origin and tunnel-bearer checks, the target's operator gate, the
availability guard, `defaults.apps.exposedTools`, deny and allow lists, the
target's data dir and secrets. The target's daemon-level tools (`app_data_*`,
`app_install`, discovery tools) are never reachable this way, only ids in its
`exposes.tools`. A refusal is a 403 `cross_app_refused` with a `code`.

**What this is not.** The calling app is the app of the route the page posted
to. A page declares it; the daemon does not prove it. Any page served from this
daemon's origin can already post to any app's route (above), so a page of app C
can post to `/apps/<A>/tool-call?crossApp=<B>` and be taken for A. The
declaration limits what a well-behaved screen does and makes the link between
two apps visible; it is not a sandbox between local pages. Rule 3 is what keeps
this safe: a `write` tool is only reachable cross-app if a direct anonymous
post to the target already reaches it, so a cross-app call never widens what a
local page can do. The tests assert exactly that, for every accepted tool.

**The agent gets nothing.** `ui.crossApp` adds no tool and no grant to the
app's agent: it is not read by `requires.apps` grants (`exposedToolGrantsFor`),
the `/mcp` gateway or the tool profiles. A link-session token stays limited to
its own app, `ui.crossApp` or not.

**Where it applies.** Only the standalone page served by the daemon
(`GET /apps/:appId/ui`) can apply the rule. In an MCP host's panel iframe and
under `agentproto app serve` / `app dev`, `callAppTool` rejects with an error
saying so and sends nothing; there is no fallback to an unchecked call. A
paired device token is refused for cross-app calls (a grant check covering both
apps was not worth the risk).

**Journal.** Each cross-app call that reaches the decision, accepted or refused,
writes one line on the daemon's stderr, in the style of the `app_call:` lines:

```
app_cross_call: originRouteApp=<app> targetApp=<app> tool=<id> result=ok|error|refused:<code>
```

`originRouteApp` is the app of the route, declared by the page (see above).
Arguments and results are never written. A request stopped earlier, by the
origin guard or the tunnel bearer check, never reaches the decision and has no
line.

The declaration is validated by `defineApp` (a list of `{ app, tools }`, no
duplicates, no `app_tool_call` or `app_link_mint`), kept on the installed
record at install and at resync, and carried on `app_list` records
(`full: true`) as `ui.crossApp`.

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

## With an owner's session key

A page opened by the owner from a messaging client calls another app the same way and with the same declaration, but only a read goes through: the target must expose it as `access: read`, its TOOL.md must agree, and it must be outside the host's closed set and the target's `ui.remote.close`. A write is refused. See [owner-opening-tools.md](owner-opening-tools.md).
