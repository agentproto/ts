---
"@agentproto/reach": minor
"@agentproto/reach-telegram": minor
"@agentproto/runtime": minor
"@agentproto/apps": patch
---

Approval previews of a free-form shape (a list of objects, a plain object, invented keys) now render as readable text instead of raw JSON: one block per list item with its first short field as a bold title and `label: value` lines, long texts as paragraphs with real line breaks, and literal `\n` sequences shown as real breaks. A free-form preview too long for one Telegram message becomes a short card (title, summary, one title per item, an honest cut count) with the button to the approval page; the approval page renders the same free-form preview as readable text. The Telegram card shows expiry as a readable date in the host machine's time zone with its abbreviation instead of an ISO timestamp, no longer prints the session id in the body, and lays deferral buttons one per row with long labels visibly shortened. Legacy `approvals.telegramApprovalCards` conversion keeps every channel of a mixed route in route order (with a load warning) instead of silently narrowing it to the Telegram entries. `approval_request` still accepts a preview outside `{ summary, sections }` and adds a `warning` naming the expected shape; the pinned payload and its hash are unchanged.
