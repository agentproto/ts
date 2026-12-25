---
"@agentproto/runtime": minor
---

The daemon re-reads agent cards when one changes: it watches the folders of the cards it read (and `.agents/`), with a short debounce, and `create_agent` triggers a reconcile. The periodic 5-minute pass stays as the safety net.
