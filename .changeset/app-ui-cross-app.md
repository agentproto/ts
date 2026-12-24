---
"@agentproto/app": minor
"@agentproto/app-client": minor
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

An app's screen can call chosen tools of another installed app. The app declares them in `ui.crossApp` (`[{ app, tools }]`, distinct from `requires.apps`), and the screen calls `callAppTool(appId, tool, args)` on `window.McpApp` (or `callAppTool` on an `@agentproto/app-client` connection). The daemon decides on every call: the calling app must declare the tool, the target must expose it in `exposes.tools`, a `write` tool must also be in the target's own `ui.tools`, an `approve` tool is refused, and a link-session or device token is always refused. The call then meets every gate a direct `POST /apps/<target>/tool-call` meets, evaluated for the target, so it never reaches more than a local page already can. The calling app is the route's app: declared by the page, not proven. The declaration gives the app's agent nothing, and each call, accepted or refused, is journaled without its arguments. In an MCP host panel and in `app serve`, `callAppTool` rejects instead of sending an unchecked call. Without a declaration nothing changes. The field is validated by `defineApp`, kept at install and resync, and documented in `docs/reference/screen-reads-another-app.md`.
