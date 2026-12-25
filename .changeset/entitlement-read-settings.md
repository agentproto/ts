---
"@agentproto/runtime": patch
---

Experimental: the entitlement reader reads the optional `kind`, `useUntil`, `device` and `devices` claims. `verifyEntitlement` takes an `enforces` option, empty by default: a `req` that names anything the caller did not declare is `unsupported`, and `useUntil` / `device` are only on the result (and in its type) when declared. A name announced in `req` without its field, a subscription or trial without `useUntil`, or an unreadable setting is `malformed`; an unknown `kind` reads as a plain licence. `allowsUse`, `matchesDevice` and `allowsEdition` answer the questions the verifier does not ask. Nothing declares `enforces` yet, and a one-time purchase reads exactly as before.
