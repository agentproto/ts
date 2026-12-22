---
"@agentproto/runtime": minor
---

Add the foundation of tool-call detach: a tool-job registry (durable running record, 24 h retention, 16 open jobs per session, boot sweep), the detach resolution with its hard synchronous floor, the report text builder with per-session batching and a hold while a question is pending, and the `tools.detach` / `tools.detachDefault` config keys. Nothing is wired into the daemon yet and the host default stays `never`, so behaviour does not change. The shared background-job registry gains the `cancelled` and `timed-out` statuses, a per-registry retention and an opt-in lazy result file; the existing tools keep their eager files and 1 h retention.
