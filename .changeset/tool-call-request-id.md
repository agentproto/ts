---
"@agentproto/runtime": minor
"@agentproto/cli": patch
"@agentproto/app-client": patch
---

A page that calls a tool through the HTTP bridge can no longer make the tool run twice when the browser re-sends a request whose connection dropped before the reply. Each `callTool` of the injected bridges (`POST /apps/:appId/tool-call` and `app serve` / `app dev`'s `POST /__agentproto/tool-call`, plus `@agentproto/app-client`'s bridge fetch) now mints one `requestId`, outside the tool's arguments, before the first send. The daemon runs a call once per (caller, `requestId`): a second request with the same id waits for the running call or gets the kept reply (an error reply included); the same id with another tool or other arguments is refused with `409 request_id_reused` and nothing runs; an id is never answered to another caller. An unusable id is a `400`. A request without `requestId` behaves as before.

The kept state is in memory only, bounded to 256 calls, 8 MiB in total, 1 MiB per reply and 120 s after a call finishes; a daemon restart forgets it. A call with an id is no longer cancelled the moment its client disconnects, only when no client has been attached for 5 s. `@agentproto/runtime/tool-call-dedupe` exports the store.
