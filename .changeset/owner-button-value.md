---
"@agentproto/runtime": patch
---

Owner opening: the session link and imported tools need a key opened from the host's own button. The button carries `?button=<value>`, made by the operator with `POST /owner-opening/button-value` (operator proof only; app, account, bot, at most 30 days); `apps.ownerOpening.buttonEpoch` withdraws every value. A button without a value keeps opening apps for reads.
