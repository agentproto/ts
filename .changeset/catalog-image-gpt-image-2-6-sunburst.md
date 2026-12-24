---
"@agentproto/model-catalog": minor
---

Add `gpt-image-2.6-sunburst` (OpenAI GPT Image 2.6 Sunburst, served by OpenRouter) to the image catalog. It accepts up to 16 reference images and is not agent-visible, so it is only used when chosen explicitly; default image lists and routing are unchanged. Its per-image `baseCost` is a reference value; real billing is per token.
