---
"@agentproto/auth": patch
"@agentproto/cli": patch
---

`agentproto auth profile rotate <id> [--endpoint <e>] [--credential-file <f> |
--credential-env <VAR>]` replaces a profile's stored secret **in place**.

`auth profile create` refuses an id that already exists, so the only way to
re-key a profile used to be delete-then-create. That loses everything the
profile carries (label, curated `models`, `routes`, `disabled`, a `subaccount`
pin), and a failing re-create leaves the machine with no profile at all.
Rotation writes the credential slot the profile already points at and touches
no metadata, so the profile keeps its identity and can never be left
half-created.

Refusals, before anything is written: an unknown id (never silently created), a
profile with no stored slot of its own (`source`-backed, or linked to a key
another tool owns), and an `--endpoint` that is not the profile's (the key
would be spent on a billing endpoint it was not issued for). The secret stays
INPUT-only: it is read from stdin, `--credential-file` or `--credential-env`,
never from an argument, and only its one-way fingerprint and `last4` come back.
