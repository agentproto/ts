---
"@agentproto/auth": minor
"@agentproto/runtime": major
"@agentproto/cli": minor
---

New command `agentproto app secret set|rm|list <appId> [<NAME>]`: store, remove and list the secrets an installed app declares under `requires.secrets`, on macOS, Windows and Linux. The value comes from a hidden prompt, a pipe or `--from-file`, is never printed, and never replaces a stored one without `--replace`. On macOS and Windows, a credential written to the key store no longer appears in the process list or in an error message; on macOS, one longer than about 4,000 characters is still passed as an argument, and a write that the Keychain did not keep is now an error. A stored value with accents or other non-ASCII characters now reads back unchanged on both systems.

A Hermes key followed by a comment on the same line is now read without the comment.

**Breaking in `@agentproto/runtime`:** for a Hermes key, `planCredentialImport` (from `@agentproto/runtime/credential-discovery`) returns `link` and no longer `copy`, because the key is not copied any more. Replace a check on `plan.copy.via === "hermes"` with `"link" in plan`, and read the key name from `plan.link.key`. `copy` is still returned for a key found in the environment.
