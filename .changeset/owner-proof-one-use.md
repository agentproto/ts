---
"@agentproto/runtime": patch
---

One Telegram proof serves one use: the owner entry page with or without a button value, the launcher, or `link-auth`. Unless the owner opening is off, `link-auth` records the proof for the link it opens: it refuses a proof already put to another use, another link included (403), and one whose use cannot be recorded (503). A link of another app than the route's is refused before anything is recorded. `link-auth` also refuses a proof with a line break inside a parameter or a parameter named twice, whether the opening is on or off.
