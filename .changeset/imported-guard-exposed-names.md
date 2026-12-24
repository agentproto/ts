---
"@agentproto/runtime": patch
---

A refusal written on the name an installed app exposes an imported tool under (`<prefix>_<name>`) is now read by the one guard every call to that tool goes through, so it holds for a call made directly with the general imported-call tool, for a step of a workflow run (for the sessions that started it), and through the app tool route, with the same refusal text. Before, only the app tool route read it. The names are read at each call from the installed apps; a refusal on another tool, a call with no session, and an app that is not installed change nothing. An imported entry of an app is found by its exact id only: its last segment is no longer taken for the short name of an app tool.

A daemon tool an app lists in its panel is judged with the `readOnlyHint` it was registered with, the one `/mcp` reads, so a rule that depends on it gives the same answer through the app tool route.
