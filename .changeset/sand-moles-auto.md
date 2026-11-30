---
"@agentproto/runtime": minor
---

Register approval channels and decision surfaces from gateway configuration. Daemon owners can add an installed adapter under `approvals.decisionAdapters` with its package name and bridge secret. The package exports `approvalDecisionAdapter` with a channel, rendering form, proof kind and actor verifier. The gateway serves authenticated decisions at `POST /approvals/:id/decision/:channel` and records the verified actor.

Telegram approval links enable the webview with an AIP-53 link token. Native Telegram actions and the legacy bridge keep their existing configuration and proofs. App card decisions now require an engine-issued ticket on their configured channel.

`decideByChannel` replaces the provider-specific engine methods. Existing records retain their original channel ids.
