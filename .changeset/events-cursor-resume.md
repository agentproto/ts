---
"@agentproto/runtime": minor
---

Resumable `GET /events`: each stored SSE frame now carries an `id: <epoch>-<seq>` line backed by a shared bounded ring (last 1000 frames or 2 MB; `remote-log` frames are not stored and get no id). Reconnecting with `Last-Event-ID` or `?lastEventId=` replays the frames after that id (filtered by `?types=`) before going live, and emits one `{ type: "gap", at, reason: "restart" | "evicted" }` frame first when the cursor is from another epoch, unparsable, or evicted. Replay subscribes to the bus first and dedupes buffered live frames by seq so no frame is lost or duplicated during the switch.
