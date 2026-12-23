---
"@agentproto/skill-pack-agentproto": patch
"@agentproto/runtime": patch
---

Teach `ap-sentinel` how to keep a watch honest: `sentinel_watch` refuses a made-up `types` name (an older daemon stores it and the watch stays silent); the list of event types `local-gh` really sends (a push and a comment send none); who is watched automatically (the session that opened the PR and its direct parent); how to prove a watch is alive; and what to tell the person waiting. The `sentinel_watch` tool reference gains the same pitfalls, and `drive-agents` routes to the skill. The sentinels guide no longer says a failing check is reported when a watch is created, and says where an event goes when its target session is closed or crashed.
