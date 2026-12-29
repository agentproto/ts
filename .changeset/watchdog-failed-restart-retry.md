---
"@agentproto/sandbox-e2b": minor
---

`agentproto sandbox watch`: a restart that changed nothing (the provider refused every pause) no longer uses up the 30-minute cooldown, so a frozen box is not left down for the whole window. It is retried after a delay that doubles from one interval up to the cooldown. A box still down 15 minutes after it was declared down gets one more `still-down` notice (translatable like the others).
