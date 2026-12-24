---
"@agentproto/runtime": minor
"@agentproto/provider-kit": minor
"@agentproto/cli": minor
---

The daemon runs the `setup[]` steps (AIP-53) of an installed app. `app_setup_status` reads where setup stands and `app_setup_run` runs one step, some or all of them, with the answers passed in (`answers`, `yes`, `decline`, `force`, `only`, `dryRun`); `agentproto app setup <appId>` takes the same input. The steps `prompt` (no secret), `choice`, `external`, `check` and `auth-profile` are handled; any other kind (a secret `prompt`, `pairing`, `oauth`, `cmd`, `x-*`) fails with `setup_unsupported_step` while the other steps still run. The ledger is kept per app, workspace and user, with the status, fingerprint, slot name and non-secret answers of each step; a `check` is evaluated on every pass and never recorded as done, a lost ledger converges through the live probes, and the older harness ledger format is still read. `app_list` shows `setup: {state, pending}` beside each app that declares steps.
