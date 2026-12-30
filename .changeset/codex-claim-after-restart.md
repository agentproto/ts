---
"@agentproto/runtime": patch
---

A Codex session that calls the daemon through the stdio bridge keeps its identity after a restart. The restarted session and the one it replaced both carry the Codex thread id, so the daemon treated the caller as an unknown external chat: no parent for `message_parent`, `session_restart` and `session_adopt` refused on its own children, wake-ups sent to an inbox it never reads. The claim now goes to the session that took over, once the replaced one is known to have stopped, and stays external when the succession is not clear. Sessions in the cold history count too, and resuming one now links it to the session that continues it. A session restarted before this version stays external while the row it replaced is kept, and restarting it again does not change that.
