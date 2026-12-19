---
"@agentproto/runtime": patch
---

The Langfuse session tracer now stamps the model on a turn's generation at creation, taken from the session metadata it already holds (derived from the session descriptor). Previously the generation only got a model when the runtime's usage snapshot reported one, and an adapter that does not report it left the generation with no model at all — Langfuse prices a generation per model, so its cost stayed at 0 even for models the project defines prices for. The usage snapshot keeps priority: a snapshot that carries a model still overwrites the seeded value. When the descriptor carries no model, the field stays absent as before.
