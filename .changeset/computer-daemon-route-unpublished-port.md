---
"@agentproto/sandbox-computer": patch
---

In `daemonRoute` mode, fail the boot right after the box is running when the controller published no host port for the daemon's guest port (a template such as `node` or `base` publishes none). Before, the install ran, the daemon reported healthy, and then every relayed request answered `404 no daemon port published`, which surfaced as an opaque session kill; the error now names the cause and the box is reclaimed.
