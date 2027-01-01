---
"@agentproto/runtime": patch
---

The `model-answers` sandbox preflight now sees a refusal from opencode, and asks with the session's own access. opencode retries a refused call without printing anything, so the probe timed out as `unknown` and the session started anyway: it now runs opencode with `--print-logs`, stops it before its own timeout, and reports the logged error. A spawn's API key is given to that one command's environment and scrubbed from its output; when the session's access cannot be reproduced in a command, the probe is skipped with a warning.
