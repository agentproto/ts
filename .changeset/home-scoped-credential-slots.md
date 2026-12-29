---
"@agentproto/auth": minor
"@agentproto/cli": minor
"@agentproto/runtime": minor
"@agentproto/inference-endpoint": minor
---

A home other than the default one now keeps its credentials in slots of its own, and creating a profile no longer replaces a credential already stored at its slot.

- With `AGENTPROTO_HOME` set to another directory, the macOS Keychain and the Linux Secret Service entries it writes, tests and deletes carry a stable suffix derived from that directory's real path. The default home keeps the names it has always used. A slot a profile already records in another home still resolves for reading.
- `createAuthProfile` fails with a clear error when the slot is occupied, for a derived slot and for an explicit `credentialRef`. Pass `overwriteExisting` (`--overwrite-credential` on `agentproto auth profile create`) to replace it on purpose. Updating a stored key and signing in again are unchanged.

A profile's recorded slot is still read from the shared store when the home's own slot is empty; plain reads, checks and deletes only see the home's own slot.
