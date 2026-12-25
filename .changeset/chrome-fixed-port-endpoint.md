---
"@agentproto/adapter-browser-chrome": patch
---

Launching Chrome with a fixed `port` no longer times out waiting for `DevToolsActivePort`, which Chrome only writes for port 0. The endpoint now comes from `http://127.0.0.1:<port>/json/version`. A port already held by another program is refused before anything starts, so the provider never attaches to a Chrome it did not launch. Port 0 is unchanged.
