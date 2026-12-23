---
"@agentproto/runtime": patch
---

Restarting a Mastra Code session continues its conversation. CLIs that run one process per turn name their conversation only during a turn, but the daemon read the id once, at spawn, when it was still empty, so `session_restart` came back blank without saying so. The id is now saved when the turn ends. A session that finished turns but has no recorded id restarts with a summary of the earlier conversation and is flagged `resumeFallback`.
