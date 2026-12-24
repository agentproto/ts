---
"@agentproto/apps": minor
"@agentproto/runtime": patch
---

The approvals panel has a "Rules" tab. It reads the rules and previews what the rules would say for an agent and a tool, with the grant the operator's command gives: the page takes the one-time code from its address, erases it from the address bar at once, exchanges it on its first read for a token valid 15 minutes, and keeps that token in the page's memory only (nothing in a storage, a cookie or an address; a reload needs the command again). Reads are made one after the other. The tab shows one row per rule (layer, target, verdict, responders, exception, timeout, and whether it was read from an older setting or is not understood), the provenance of the seal once at the top, the rules written by hand in the configuration with the effect they really have, and says why whenever a list is empty or a row could not be read. The preview always lists what it takes for granted and what it cannot judge. Without a grant the tab stays visible and says how to open it; the other tabs work as before. Everything the page receives is escaped before it is shown.
