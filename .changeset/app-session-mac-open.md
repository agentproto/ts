---
"@agentproto/command-sandbox": patch
"@agentproto/runtime": patch
---

On macOS, a session of an app can no longer ask the system to open a file, a page or an application (`open`), nor send messages to other applications (AppleScript). An agent that needs the user to see a page gives its address instead. The checkpoint of such a session has no git status. Sessions that belong to no app are unchanged.
