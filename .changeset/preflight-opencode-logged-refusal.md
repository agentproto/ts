---
"@agentproto/runtime": patch
---

The `model-answers` sandbox preflight now sees a refusal from opencode. opencode retries a refused call without printing anything, so the probe timed out as `unknown` and the session started anyway. The probe now runs opencode with `--print-logs`, stops it before its own timeout, and reports the logged error.
