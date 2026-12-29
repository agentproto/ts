---
"@agentproto/runtime": minor
---

An app opened by its owner from a chat can now open one agent session of the session app. A new route trades the owner's key of that app for the same link-session token the link in a chat message yields (same tool scope, same reads of that one session), bound to the key: it stops with the key (account, bot, app switch or app list withdrawn; host restart), its live stream is closed, it lasts 30 minutes at most, only agent sessions by exact id are accepted, and each issue and refusal is audited with the client's address and limited per account. The page bridge gains `openSession(sessionId)`, which returns the token without exposing the key.
