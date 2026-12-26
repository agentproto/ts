---
"@agentproto/cli": minor
"@agentproto/runtime": patch
---

`agentproto app serve` and `agentproto app dev` accept bridge calls from their own pages only. On `/__agentproto/*` (tool calls and uploads) a request is answered when it has no `Origin` (unless the browser says `Sec-Fetch-Site: cross-site`), when its `Origin` is the address being served, a loopback page, an origin given with the new repeatable `--allow-origin <origin>` or the origin of `AGENTPROTO_PUBLIC_URL`; any other `Origin`, `null` included, gets 403 before the body is read, with no tool called and no file written. CORS headers are sent only to an accepted origin, never `*`, preflight included, and `Vary: Origin` is added. While listening on loopback, a `Host` that is not a loopback name (and not the host of an `--allow-origin`) gets 403.

**Behavior change:** pages served from another origin, and pages opened from `file://` (their `Origin` is `null`), are no longer accepted; serve the page with `app serve`, or declare its origin with `--allow-origin`. `app dev` applies the same rules to its bridge (it listens on `127.0.0.1` only); a Vite page opened through a network name needs `--allow-origin`.

The runtime launches `app serve` in a sandbox box with the box's public address in `AGENTPROTO_PUBLIC_URL` (its origin only), so the page reached through that address keeps working; an older CLI in the box image ignores the variable.
