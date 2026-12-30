---
"@agentproto/adapter-opencode": patch
"@agentproto/harness": patch
"@agentproto/runtime": patch
---

Bump the opencode adapter pin to `@opencode/cli` 2.7.0, and record that running without built-in tools was proven on that version. Re-measure the built-in agents permission table on 2.7.0 (`explore` also allows `execute`; `plan` also denies `opencode_api`) so `OPENCODE_BUILTIN_VERSION` follows the pin.
