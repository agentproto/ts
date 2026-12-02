---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Restore compatibility with app installations that predate the AIP-53 data markers. The daemon's own default data root (`~/.agentproto/app-data`) and default state root (`~/.agentproto/app-state`) no longer require a root marker for a never-initialized app: an existing install there is served in legacy mode instead of being refused `APP_DATA_UNAVAILABLE`. The exemption is narrow - a configured `apps.dataRoot` / `apps.stateRoot` / `apps.dataDirs`, a non-default `AGENTPROTO_APP_DATA_ROOT`, or a recorded root id still requires the marker. A data dir that holds files but no app marker is now adopted (served on read, app marker and root id written on the first write) instead of refused `APP_DATA_CONFLICT`; an unreadable marker, a marker naming another app or root, and a recorded root-id mismatch are still refused.
