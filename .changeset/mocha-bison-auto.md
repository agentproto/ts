---
"@agentproto/runtime": minor
---

The MCP Apps approval card renders the one reach preview convention. `approval_card_list` (app-only) now hands each card the preview already parsed by `@agentproto/reach` (`summary`, `sections`, `links`, `attachments` — the same parser the Telegram card and the REACH message use) instead of the raw `preview`; the card page renders that model and no longer parses anything of its own. A rich preview shows its sections, links and attachments on the card; legacy preview shapes are tolerated the way every other surface tolerates them: kept on the record for the approval page, dropped by the card.
