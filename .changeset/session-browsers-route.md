---
"@agentproto/runtime": minor
---

`GET /sessions/:id/browsers` lists every browser tab a session opened (open tabs from Bureau's `browser_list_owned_tabs`, closed tabs from the session's recordings plus the live relay's kept videos), merged newest-first with opaque cursor pagination (`?limit`, default 20, max 50) and `partial: true` when one source fails. Each entry carries an opaque id, state, host/title for open tabs, its recording manifest and two pixel routes: `GET /sessions/:id/browsers/:browserId/thumbnail.jpg` (open tabs reuse the shared screencast frame cache without capturing; closed tabs serve the recording's first frame) and `GET|HEAD /sessions/:id/browsers/:browserId/recording.mp4` (Range-aware proxy of the kept mp4). All three routes sit behind the same per-boot session gate and link-token rules as the screencast and live-replay reads (`browserSessionId` claim included, HEAD only for the recording).
