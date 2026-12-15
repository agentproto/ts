---
"@agentproto/runtime": patch
---

Pass a model-less spawn's declared default model to derived-from-model adapters (opencode, mastracode, jcode) so the harness runs the model the descriptor and billing assume, instead of its own silent vendor default.
