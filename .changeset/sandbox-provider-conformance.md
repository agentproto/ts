---
"@agentproto/sandbox": minor
"@agentproto/sandbox-instabox": patch
"@agentproto/sandbox-box": patch
"@agentproto/sandbox-daytona": patch
---

Add a shared sandbox provider conformance suite (`@agentproto/sandbox/conformance`) that checks the `SandboxProvider`/`BootedSandbox` contract (boot, exec, file round-trip, stop idempotency, quota error mapping, teardown, and capability-gated pause/connect/expose). Wire it into the instabox, box, and daytona provider test suites with their existing fakes, and document an env-gated integration template.
