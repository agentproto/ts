---
"@agentproto/reach": patch
"@agentproto/reach-telegram": patch
---

Telegram approval cards no longer print `preview.presentation` as a text line (it is a presentation preference, read only to choose the card form), and sections written with `body` are accepted as an alias of `text` by the shared preview parser, so the card and the approval page agree.
