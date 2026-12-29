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

Upgrade note for a home other than the default one that already holds secrets: app secrets, imported MCP secrets and connections, and workspace git tokens saved before this change sit in the shared slot, which that home no longer reads. When one is missing and an entry of that name exists in the shared slot, the error says so (existence only, never the value): store the secret again, or sign in again for an MCP connection. Nothing is copied automatically, so a single-use refresh token is never shared between two homes. Deleting a profile whose key only exists in the shared slot leaves that entry alone and says it is still there. A read that fails on the home's own slot (timeout, locked keychain) is an error and never falls through to the shared one.

A workspace remote's git token is likewise read only from the home's own slot, so a token stored in the default home must be stored again from another home (the error says so). The daemon HTTP `POST /auth/profiles` route and the `auth_profile_create` tool accept `overwriteExisting`.
