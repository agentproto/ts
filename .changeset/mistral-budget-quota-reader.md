---
"@agentproto/quota": minor
"@agentproto/runtime": minor
"@agentproto/model-catalog": patch
"@agentproto/catalog-sync": patch
---

Add a Mistral quota reader: `quota status` now reports the monthly coding-agent and API budgets (`vibe-month`, `api-month`) of Mistral API-key profiles from the billing budget endpoint, with the amount used, the cap, the currency and the reset date. Refresh the Mistral model list: add the models now served (including `mistral-large-4-0`, `zai-glm-5-4`, `zai-glm-5-3-flash`, `deepseek-v4-1-flash-1017` and the Voxtral transcribe and text-to-speech 3 models) and drop the ids Mistral no longer lists.
