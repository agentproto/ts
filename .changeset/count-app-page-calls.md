---
"@agentproto/runtime": minor
---

The daemon now counts which apps' pages call which app, to prepare `ui.crossApp`. It only counts: nothing is refused and no response changes. A request to `POST /apps/:id/tool-call`, `POST /apps/:id/link-auth` or `GET /apps/:id/external-blob` is noted as the page calling its own app, another app, an unknown caller, or a caller outside a browser. Only two ids of installed or built-in apps, a number and the first and last dates are kept, in one file under the daemon's state directory (written rarely, in batches, mode 0600). `daemon_health` returns the counts when called with `appPageCalls: true`, and refuses them to an app call that carries no session token. A request is noted once answered, and not when it was refused for want of proof. The counts belong to the gateway: one that does not persist keeps them in memory and writes nothing, and a file that cannot be read as a counts file is kept aside (`.corrupt`) rather than overwritten.
