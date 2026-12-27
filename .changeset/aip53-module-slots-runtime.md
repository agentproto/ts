---
"@agentproto/runtime": minor
---

AIP-53 1.6.0: the runtime reads module slots and modules, `app_call` without waiting, and an approve tool across apps.

`@agentproto/runtime` re-checks the binding on every use. New read tool `app_modules` reports both sides with a reason and a detail for each refusal. New tool `app_module_call` lets a host agent call a role of a module bound to its own app, and the bridge gains `callModuleRole(slot, role, args)` for the host's page; a write role from a page needs the module's own `ui.tools`, and a link token, a device token or an owner opening never calls a role. `app_call` takes `wait` (default `true`); `wait: false`, or a wait bound reached first, returns `{ runId, status: "running" }` instead of an error. A cross-app call to an `access: approve` tool is accepted when the host can keep the approval request for the human who decides: the daemon opens the request, waits for the answer and runs the tool only once approved. A `write` tool the target did not open to a page stays out of reach. The install plan counts a module's host as a hard dependency. `AppCallErrorCode` keeps `"timeout"`, now marked deprecated: a reached bound returns a run reference and the code is no longer emitted.
