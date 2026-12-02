---
"@agentproto/app": minor
"@agentproto/runtime": minor
---

Add app-declared routines (APP.md routines[]) and register them

A person turns an app routine on or off with `routine_set_enabled { ref: "<appId>/<id>", enabled }` (REST: `POST /routine-defs/:ref/enabled`); the choice is kept on the installed app record, so it survives restarts and is removed with the app.
