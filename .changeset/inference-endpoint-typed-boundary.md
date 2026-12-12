---
"@agentproto/inference-endpoint": patch
---

The proxy's entry file is split into modules by section, and the JSON it reads at its edges (request bodies, upstream responses and stream events) is now parsed into a zod-checked object instead of `any`. Public exports are unchanged. A body that is valid JSON but not an object now gets the 400 message "Request body must be a JSON object", and pack tool filters that empty the tool list on a provider with a tool cap no longer throw.
