---
"@agentproto/runtime": patch
---

Internal refactor, no behavior change: move the `WS /sessions/:id/pty` bridge (`rejectUpgrade`, `handlePtyWebSocket`, the PTY backpressure helpers) out of `http-server.ts` into `http-pty-websocket.ts`, and the session streaming helpers (`deliverRecordsExactlyOnce`, the AI UI message stream writer, transcript seq/record readers, `sendJsonNegotiated`) into `http-session-streams.ts`. The public names stay re-exported from `http-server.ts`.
