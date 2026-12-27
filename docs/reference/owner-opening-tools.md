# What an owner's session key may call

When the owner opens an app from a messaging client (AIP-53, "Owner opening from a messaging client"), the page gets a session key. The key is a kind of its own, sent in its own header, and it reaches one route: `POST /apps/<appId>/tool-call`. This page says what that route does with a call that carries one.

The key adds no right. A call it opens runs through the same path as a call from the app's own page, with the same action gate. No session is named, and no human approval can be asked: a call that would need one is refused. App tools are judged for `owner-opening:<account>`, never as the operator. A call is stopped after 60 seconds, and an answer over 2 MiB is replaced by `result_too_large`.

## The decision

One pure function (`apps/owner-opening/decide.ts`) answers open or closed, in this order:

1. An envelope call (`app_tool_call`) is unwrapped, up to 3 levels, and the inner tool is what is judged. An inner call naming another app is closed.
2. The closed set wins over everything, `ui.remote.open` included.
3. The tool must be in this app's own `ui.tools`. The tools a page gets for free (the runner pickers' listings) have no exemption: list them in `ui.tools` like any other.
4. A tool in `ui.remote.close` is closed.
5. Who runs the tool is resolved before the class is decided. An imported tool is closed. A tool the app bundles (a TOOL.md) is the app's, even when it bears the name of a host tool. Anything else is a host tool.
6. A host tool is open only if it is in the host's open list (below). An app tool is a read when its `exposes` entry says `access: read` or its TOOL.md says `risk_level: 0`, `cost_class: trivial` and no approval. Where the two disagree the stricter wins: a TOOL.md with an approval, a cost other than trivial, a non-empty `mutates` or a risk above 0 is not a read, whatever `exposes` says. A tool with no TOOL.md is closed.
7. `ui.remote.open` may open a small write: the tool must be in `ui.tools`, outside the closed set, have a TOOL.md with `approval: auto`, a trivial cost and a risk of at most 1, and not be exposed as `access: approve`.

On `app_data_*` and `app_state_*` the app id of the route is forced. A value naming another app is refused, never rewritten.

Every closed call answers `403 {"error":"host_only"}`, with no detail that could name another app. The reason is written to the audit line.

## Another app, through `ui.crossApp`

With the key, a call to another app's tool (`?crossApp=<target>`) is open only if: the key's app declares the tool in `ui.crossApp`; the target exposes it with `access: read` and its TOOL.md agrees (the stricter wins); it is outside the closed set and the target's `ui.remote.close`; and the target is installed, not closed by the owner, not isolated and not `access.remote: false`. A write is refused. Link and device tokens keep being refused there.

## Files a page shows

An image or a PDF loaded from a host folder comes from `GET /apps/<appId>/external-blob`, through an `<img>` or an `<iframe>` that cannot send a header. The key never goes in a URL, so this route stays closed to it.

## Host reads that are open

`app_data_list`, `app_data_read`, `app_state_get`, `app_state_list`, `adapter_list`, `adapter_models`, `catalog_models`, `harness_capabilities`, `harness_list`, `harness_models`, `harness_preset_list`, `daemon_health`, `host_load`, `tool_help`.

The list is in `apps/owner-opening/closed-set.ts` and is frozen by a test: a new host read is closed until someone classifies it by hand. The closed set, with a reason per entry, is in the same file: accounts and credentials, devices and pairing, tunnels, host configuration, host files and directories, terminals and command output, imported MCP servers, approvals, sessions and their content, memory, other apps, automation state, and anything that spends, starts an agent, installs, updates or removes.

## The install and update plans

`app_install_plan` lists, on a step read from a local directory, `ownerOpens`: the tools of `ui.remote.open`. `app_resync` answers `ownerOpens` and, when the update adds one, `ownerOpensAdded`. Install also warns about an `ui.remote.open` entry the host will never open.
