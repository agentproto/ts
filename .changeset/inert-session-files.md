---
"@agentproto/runtime": patch
---

Serve session files with stricter response headers. Attachments are sent with `nosniff` and, except PDF, a sandboxing Content-Security-Policy. The raw artifact route keeps its policy and adds `sandbox` (scripts still run, on an opaque origin, so an HTML artifact has no browser storage). The raw session export is sent with `nosniff`.
