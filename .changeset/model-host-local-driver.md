---
"@agentproto/model-host": minor
---

Add the `local` driver: a free, on-device target (`localTarget`, jurisdiction `device`) served by an engine already installed on the machine (llama-server for gguf, an MLX server) started through an injectable `Launcher`, with idle shutdown. `Jurisdiction` gains `device`, which satisfies every data-location requirement.
