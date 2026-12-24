---
"@agentproto/apps": minor
---

The folder-form `mail-triage` app now keeps a report of each triage pass. `lib/runs.mjs` owns the pass schema (`runs/<id>.json`, `runs/index.json`, `waiting.json`), the day, week and month totals (filed, marked read, trashed, drafts created, replies sent; a value that was not measured is `null`, never 0) and the health of the triage. A pass left started past `settings.stale_after_min` reads as failed without rewriting its file, and a later report replaces that failure. Three bundled tools, each with its `cli` driver and a proposed agreement level in its `TOOL.md`, are declared in `APP.md`: `mailtriage.run.open`, `mailtriage.run.record` (minimal shape check only) and `mailtriage.run.list` (paginated, with period, family and failure filters).
