---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

`POST /sessions/:id/restart` (and so `agentproto sessions restart <id>`) now restarts a session the daemon's in-memory registry no longer holds, from its disk sidecar (`sessions/<id>/index.json`) and the conversation link index, instead of answering "no session found". The adapter conversation is resumed. The sidecar now also records the spawn settings a restart needs (posture, effort, harness, context profile and continuity, access profile reference, keep-alive, command sandbox, permission hold, prompt allow-list, adapter conversation id and config dir, and the mount names only, never their env or header values). The response carries `coldRestore: { from: "disk", notRestored: [...] }` naming what the disk could not give back (mounts always; the other settings for a sidecar written before this change), and the CLI prints it. A session on disk with no recorded conversation id answers `409 cold_session_not_resumable`; a session unknown everywhere still answers 404.
