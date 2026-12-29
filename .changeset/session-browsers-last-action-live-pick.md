---
"@agentproto/runtime": patch
---

`GET /sessions/:id/browsers` entries now carry `lastActionAt` (ISO time, or null): the last time the session drove that open tab with an action tool (click, fill, navigate, ...). Viewing a tab (the screencast reader, the live relay, a listing) does not count. `GET /sessions/:id/live.mjpeg` accepts `?browser=<id from /browsers>` to start on that open tab instead of the newest one; an unknown, closed or malformed id falls back to the usual pick, so an older page is unaffected.
