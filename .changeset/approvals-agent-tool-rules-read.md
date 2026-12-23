---
"@agentproto/runtime": minor
---

Agent x tool rules, read side. A new module reads an `approvals.rules` block (`defaults`, groups, per-agent layers with `extends`, patterns with `[field]` and `(glob)`, responders and joint groups) and resolves a call in the five steps of the approvals spec: a refusal the host already holds, an agent the daemon cannot name, the written rules, the default the tool declares, then `"*"`. It handles several subjects per call, compound shell commands (the strictest part wins, and a text pattern never loosens a command it cannot read with certainty), sub-agents bounded by their launchers, and older `tools.modes` settings.

Rules are only trusted once a proven human has sealed them. The seal keeps the exact block, its hash, the author, the channel and the date; the sealed copy decides, and a block found in the configuration that differs from it can only make a call stricter, never pick a responder, and is reported. `approvals.rules` joins the operator-only keys; `config_set` still refuses it. The daemon cannot stop a process running as the same operating-system user from rewriting its own state files, the seal included.

No call site uses the resolution yet: without an `approvals.rules` block and without a seal, every call behaves exactly as before. `permissions_explain` takes a `target` (and optionally `matchString`, `shell`, `category`, `toolInput`) and shows the verdict, the rule, the reason, the responders and whether the sealed rules, a stricter unsealed rule or today's path answered.
