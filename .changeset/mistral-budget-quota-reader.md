---
"@agentproto/quota": minor
"@agentproto/runtime": minor
"@agentproto/model-catalog": patch
"@agentproto/catalog-sync": patch
"@agentproto/cli": patch
---

Add a Mistral quota reader: `quota status` now reports the monthly coding-agent and API budgets (`vibe-month`, `api-month`) of Mistral API-key profiles from the billing budget endpoint, with the amount used, the cap, the currency and the reset date. Refresh the Mistral model list and prices: add the models now served (including `mistral-large-4-0`, `zai-glm-5-4`, `zai-glm-5-3-flash`, `deepseek-v4-1-flash-1017` and the Voxtral transcribe and text-to-speech 3 models) and drop the ids Mistral no longer lists. Mistral prices now come from the public La Plateforme price list (OpenRouter only for ids it does not carry), every alias is priced as the model it bills as, and the models served under the Vibe budget carry `subscriptionIncluded: ["mistral-vibe"]`. The retired Devstral placeholder rows are gone. The `mistral-vibe` harness now declares the models Vibe's own catalog offers (read by catalog-sync from `/v1/model-catalog?surface=vibe-code`, with their list price and cost relative to Mistral Large 4) instead of a hand-written list. A bare model id the catalog does not know yet is now accepted by a profile's allow-list when the requested route is the profile's own endpoint, so a model newer than the running build no longer needs a vendor prefix.
