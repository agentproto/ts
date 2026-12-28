---
"@agentproto/runtime": patch
---

`model_complete` now answers for reasoning models. Two things blocked them: the one-shot read `choices[].message.content` as a string only, while those models send an array of typed parts (the answer is the `text` parts; a `thinking` part is the model's scratchpad and is never returned as the completion), and a caller sending `temperature` got an HTTP 400 ("temperature is controlled by reasoning_effort for this model; omit it or use 1.0"). The call is now retried once without a temperature for that refusal only; any other 400 still fails on the first attempt.
