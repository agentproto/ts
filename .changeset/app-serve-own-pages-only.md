---
"@agentproto/cli": patch
---

`agentproto app serve` and `agentproto app dev` accept bridge calls from their own pages only. On `/__agentproto/*` (tool calls and uploads) a request is answered when it has no `Origin` (unless the browser says `Sec-Fetch-Site: cross-site`), when its `Origin` is the address being served, a loopback page, an origin given with the new repeatable `--allow-origin <origin>` or the origin of `AGENTPROTO_PUBLIC_URL`; any other `Origin`, `null` included, gets 403 before the body is read, with no tool called and no file written. CORS headers are sent only to an accepted origin, never `*`, preflight included. While listening on loopback, a `Host` that is not a loopback name (and not the host of an `--allow-origin`) gets 403. A page opened from `file://` is no longer accepted: serve it with `app serve`. `app dev` applies the same rules to its bridge (it listens on `127.0.0.1` only); a Vite page opened through a network name needs `--allow-origin`.
