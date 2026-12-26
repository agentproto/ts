---
"@agentproto/runtime": patch
---

The provenance footer on PRs and comments no longer prints the session label or the working directory, so nothing local leaks into public repositories. It still shows the session id, engine, model, tokens, cost and host.
