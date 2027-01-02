---
"@agentproto/runtime": minor
---

Add the operator setting `apps.framed` (off by default): the screen of each listed installed app runs inside a sandboxed frame at its usual address, and the frame calls the daemon only through the app's own tools. A framed screen is a single HTML file, without browser storage, cross-app calls or owner openings.
